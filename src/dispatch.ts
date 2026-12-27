import { randomUUID } from "node:crypto";
import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { config } from "./config.ts";
import { query, withTransaction } from "./db.ts";
import { enqueueDispatch, offerExpiryQueue } from "./queues.ts";
import { redis } from "./redis.ts";
import { distanceMeters } from "./domain.ts";

type GeoEntry = [string, string];
type RiderCandidate = { id: string; distance: number };

const geoKey = "riders:locations";

export async function saveRiderLocation(
  riderId: string,
  location: { lat: number; lng: number; timestamp: number }
): Promise<boolean> {
  const script = `
    local current = redis.call('HGET', KEYS[2], 'timestamp')
    if current and tonumber(ARGV[4]) < tonumber(current) then return 0 end
    redis.call('GEOADD', KEYS[1], ARGV[2], ARGV[3], ARGV[1])
    redis.call('HSET', KEYS[2], 'lat', ARGV[3], 'lng', ARGV[2], 'timestamp', ARGV[4], 'last_seen', ARGV[5])
    return 1
  `;
  const result = await redis.eval(
    script,
    2,
    geoKey,
    `rider:${riderId}:location`,
    riderId,
    location.lng,
    location.lat,
    location.timestamp,
    Date.now()
  );
  return result === 1;
}

export async function nearbyRiderIds(lat: number, lng: number): Promise<RiderCandidate[]> {
  const results = (await redis.geosearch(
    geoKey,
    "FROMLONLAT",
    lng,
    lat,
    "BYRADIUS",
    config.DISPATCH_RADIUS_METERS,
    "m",
    "WITHDIST",
    "ASC",
    "COUNT",
    100
  )) as GeoEntry[];

  const cutoff = Date.now() - 60_000;
  const pipeline = redis.pipeline();
  for (const [riderId] of results) {
    pipeline.hget(`rider:${riderId}:location`, "last_seen");
  }
  const locations = await pipeline.exec();

  return results.flatMap(([id, distance], index) => {
    const lastSeen = Number(locations?.[index]?.[1] ?? 0);
    if (lastSeen < cutoff) return [];
    return [{ id, distance: Number(distance) }];
  });
}

async function tryOffer(orderId: string, riderId: string): Promise<string | null> {
  return withTransaction(async (client) => {
    const orderResult = await client.query<{
      status: string;
      assigned_rider_id: string | null;
    }>("SELECT status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
    const order = orderResult.rows[0];
    if (!order || order.status !== "READY" || order.assigned_rider_id) return null;

    const pendingOffer = await client.query(
      "SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'",
      [orderId]
    );
    if (pendingOffer.rowCount) return null;

    const riderResult = await client.query<{
      capacity: number;
      reserved_slots: number;
    }>("SELECT capacity, reserved_slots FROM riders WHERE actor_id = $1 FOR UPDATE", [riderId]);
    const rider = riderResult.rows[0];
    if (!rider) return null;

    const activeResult = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM orders
       WHERE assigned_rider_id = $1 AND status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
      [riderId]
    );
    if (Number(activeResult.rows[0]?.count ?? 0) + rider.reserved_slots >= rider.capacity) return null;

    await client.query(
      `INSERT INTO dispatch_attempts (order_id, rider_id)
       VALUES ($1, $2) ON CONFLICT (order_id, rider_id) DO NOTHING`,
      [orderId, riderId]
    );
    const attempted = await client.query(
      "SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status IN ('EXPIRED', 'DECLINED', 'CANCELLED')",
      [orderId, riderId]
    );
    if (attempted.rowCount) return null;

    const offerId = randomUUID();
    const expiresAt = new Date(Date.now() + config.OFFER_TIMEOUT_SECONDS * 1000);
    await client.query("UPDATE riders SET reserved_slots = reserved_slots + 1 WHERE actor_id = $1", [riderId]);
    await client.query(
      `INSERT INTO offers (id, order_id, rider_id, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [offerId, orderId, riderId, expiresAt]
    );
    return offerId;
  });
}

export async function dispatchOrder(orderId: string): Promise<void> {
  const result = await query<{
    restaurant_latitude: number;
    restaurant_longitude: number;
  }>(
    `SELECT r.latitude AS restaurant_latitude, r.longitude AS restaurant_longitude
     FROM orders o JOIN restaurants r ON r.actor_id = o.restaurant_id
     WHERE o.id = $1 AND o.status = 'READY' AND o.assigned_rider_id IS NULL`,
    [orderId]
  );
  const restaurant = result.rows[0];
  if (!restaurant) return;

  const previouslyTried = await query<{ rider_id: string }>(
    "SELECT rider_id FROM dispatch_attempts WHERE order_id = $1",
    [orderId]
  );
  const excluded = new Set(previouslyTried.rows.map((row) => row.rider_id));
  const candidates = await nearbyRiderIds(restaurant.restaurant_latitude, restaurant.restaurant_longitude);

  for (const candidate of candidates) {
    if (excluded.has(candidate.id)) continue;
    const offerId = await tryOffer(orderId, candidate.id);
    if (!offerId) continue;

    try {
      await offerExpiryQueue.add(
        "expire-offer",
        { offerId },
        { delay: config.OFFER_TIMEOUT_SECONDS * 1000 }
      );
    } catch (error) {
      await expireOffer(offerId);
      throw error;
    }
    return;
  }

  const pending = await query(
    "SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now()",
    [orderId]
  );
  if (pending.rowCount) return;

  await query(
    `INSERT INTO order_events (order_id, to_status, details)
     VALUES ($1, 'READY', $2::jsonb)`,
    [orderId, JSON.stringify({ dispatch: "no_eligible_rider" })]
  );
}

export async function expireOffer(offerId: string): Promise<void> {
  const orderId = await withTransaction(async (client) => {
    const lookup = await client.query<{ order_id: string }>(
      "SELECT order_id FROM offers WHERE id = $1",
      [offerId]
    );
    if (!lookup.rows[0]) return null;

    const orderResult = await client.query<{ status: string; assigned_rider_id: string | null }>(
      "SELECT status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE",
      [lookup.rows[0].order_id]
    );
    if (!orderResult.rows[0]) return null;

    const offerResult = await client.query<{
      order_id: string;
      rider_id: string;
      status: string;
      expires_at: Date;
    }>("SELECT order_id, rider_id, status, expires_at FROM offers WHERE id = $1 FOR UPDATE", [offerId]);
    const offer = offerResult.rows[0];
    if (!offer || offer.status !== "PENDING" || offer.expires_at.getTime() > Date.now()) return null;

    await client.query(
      "UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1",
      [offerId]
    );
    await client.query(
      "UPDATE riders SET reserved_slots = GREATEST(reserved_slots - 1, 0) WHERE actor_id = $1",
      [offer.rider_id]
    );
    await client.query(
      `INSERT INTO order_events (order_id, to_status, details)
       VALUES ($1, $2, $3::jsonb)`,
      [offer.order_id, orderResult.rows[0].status, JSON.stringify({ offer_expired: offerId })]
    );
    return orderResult.rows[0].status === "READY" && !orderResult.rows[0].assigned_rider_id
      ? offer.order_id
      : null;
  });

  if (orderId) await enqueueDispatch(orderId);
}

export async function dispatchNearbyReadyOrders(lat: number, lng: number): Promise<void> {
  const orders = await query<{
    id: string;
    latitude: number;
    longitude: number;
  }>(
    `SELECT o.id, r.latitude, r.longitude
     FROM orders o JOIN restaurants r ON r.actor_id = o.restaurant_id
     WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
     ORDER BY o.created_at
     LIMIT 500`
  );
  const nearby = orders.rows.filter(
    (order) =>
      distanceMeters({ lat, lng }, { lat: order.latitude, lng: order.longitude }) <=
      config.DISPATCH_RADIUS_METERS
  );
  await Promise.all(nearby.map((order) => enqueueDispatch(order.id)));
}

export function startDispatchWorkers(): { close: () => Promise<void> } {
  const connection = (): Redis =>
    new Redis(config.REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: true });
  const dispatchWorker = new Worker<{ orderId: string }>(
    "dispatch",
    async (job) => dispatchOrder(job.data.orderId),
    { connection: connection(), concurrency: 20 }
  );
  const expiryWorker = new Worker<{ offerId: string }>(
    "offer-expiry",
    async (job) => expireOffer(job.data.offerId),
    { connection: connection(), concurrency: 20 }
  );
  dispatchWorker.on("failed", (job, error) => {
    console.error("Dispatch job failed", { jobId: job?.id, error });
  });
  expiryWorker.on("failed", (job, error) => {
    console.error("Offer expiry job failed", { jobId: job?.id, error });
  });
  return {
    close: async () => {
      await Promise.all([dispatchWorker.close(), expiryWorker.close()]);
    }
  };
}
