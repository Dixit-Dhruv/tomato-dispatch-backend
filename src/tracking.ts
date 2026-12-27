import { createSubscriber, redis } from "./redis.ts";
import { query } from "./db.ts";
import { distanceMeters, estimateEtaMinutes } from "./domain.ts";

export type TrackingEvent = {
  type: "status" | "location" | "connected";
  order_id: string;
  status?: string;
  lat?: number;
  lng?: number;
  eta_minutes?: number;
  timestamp: number;
};

export async function publishTracking(orderId: string, event: Omit<TrackingEvent, "order_id" | "timestamp">): Promise<void> {
  const payload: TrackingEvent = {
    ...event,
    order_id: orderId,
    timestamp: Date.now()
  };
  await redis.publish(`tracking:${orderId}`, JSON.stringify(payload));
}

export async function trackingSnapshot(orderId: string): Promise<TrackingEvent> {
  const order = await query<{
    status: string;
    assigned_rider_id: string | null;
    delivery_latitude: number;
    delivery_longitude: number;
  }>(
    `SELECT status, assigned_rider_id, delivery_latitude, delivery_longitude
     FROM orders WHERE id = $1`,
    [orderId]
  );
  const row = order.rows[0];
  if (!row) {
    return { type: "status", order_id: orderId, status: "UNKNOWN", timestamp: Date.now() };
  }

  if (!row.assigned_rider_id) {
    return {
      type: "status",
      order_id: orderId,
      status: row.status,
      timestamp: Date.now()
    };
  }

  const location = await redis.hmget(
    `rider:${row.assigned_rider_id}:location`,
    "lat",
    "lng",
    "last_seen"
  );
  if (!location[0] || !location[1] || Number(location[2] ?? 0) < Date.now() - 60_000) {
    return {
      type: "status",
      order_id: orderId,
      status: row.status,
      timestamp: Date.now()
    };
  }

  const lat = Number(location[0]);
  const lng = Number(location[1]);
  const distance = distanceMeters(
    { lat, lng },
    { lat: row.delivery_latitude, lng: row.delivery_longitude }
  );
  return {
    type: "location",
    order_id: orderId,
    status: row.status,
    lat,
    lng,
    eta_minutes: estimateEtaMinutes(distance),
    timestamp: Date.now()
  };
}

export function subscribeTracking(orderId: string): { subscriber: ReturnType<typeof createSubscriber>; channel: string } {
  return { subscriber: createSubscriber(), channel: `tracking:${orderId}` };
}
