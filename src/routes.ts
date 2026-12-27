import type { FastifyInstance } from "fastify";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { assertActorId } from "./auth.ts";
import { config } from "./config.ts";
import { query, withTransaction } from "./db.ts";
import { ApiError } from "./errors.ts";
import { canonicalJson, distanceMeters, estimateEtaMinutes, hashRequest, validateTransition, type OrderStatus } from "./domain.ts";
import { enqueueDispatch } from "./queues.ts";
import { dispatchNearbyReadyOrders, saveRiderLocation } from "./dispatch.ts";
import { redis } from "./redis.ts";
import { publishTracking, subscribeTracking, trackingSnapshot } from "./tracking.ts";

const coordinateSchema = z.object({
  lat: z.coerce.number().finite().min(-90).max(90),
  lng: z.coerce.number().finite().min(-180).max(180)
});

function fail(statusCode: number, code: string, message: string): never {
  throw new ApiError(statusCode, code, message);
}

function deliveryCoordinates(body: Record<string, unknown>) {
  const nested = body.delivery_address as Record<string, unknown> | undefined;
  const lat = body.delivery_latitude ?? body.lat ?? body.latitude ?? nested?.lat;
  const lng = body.delivery_longitude ?? body.lng ?? nested?.lng;
  const parsed = coordinateSchema.safeParse({ lat, lng });
  if (!parsed.success) fail(400, "VALIDATION_ERROR", "Valid delivery coordinates are required");
  return parsed.data;
}

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/ready", async (request, reply) => {
    try {
      await query("SELECT 1");
      await redis.ping();
      return { status: "ready" };
    } catch (error) {
      request.log.error({ err: error }, "Readiness check failed");
      return reply.code(503).send({
        error: { code: "DEPENDENCY_UNAVAILABLE", message: "A required service is unavailable" }
      });
    }
  });

  app.post("/api/eval/actors", async (request, reply) => {
    if (!config.EVAL_ACTORS_ENABLED) fail(404, "NOT_FOUND", "Evaluation actor setup is disabled");
    const body = (request.body ?? {}) as Record<string, unknown>;
    const ridersCount = Number(body.riders ?? 0);
    const restaurantsCount = Number(body.restaurants ?? 0);
    const customersCount = Number(body.customers ?? 0);
    const capacity = Number(body.rider_capacity ?? 2);
    const near = coordinateSchema.safeParse(body.near);
    if (
      !Number.isInteger(ridersCount) || ridersCount < 0 ||
      !Number.isInteger(restaurantsCount) || restaurantsCount < 0 ||
      !Number.isInteger(customersCount) || customersCount < 0 ||
      !Number.isInteger(capacity) || capacity <= 0 || !near.success
    ) {
      fail(400, "VALIDATION_ERROR", "Invalid evaluation actor configuration");
    }

    const riders: Array<{ id: string; token: string; capacity: number }> = [];
    const restaurants: Array<{ id: string; token: string }> = [];
    const customers: Array<{ id: string; token: string }> = [];
    await withTransaction(async (client) => {
      for (let i = 0; i < ridersCount; i++) {
        const result = await client.query<{ id: string }>("INSERT INTO actors (role) VALUES ('rider') RETURNING id");
        const id = result.rows[0]!.id;
        await client.query("INSERT INTO riders (actor_id, capacity) VALUES ($1, $2)", [id, capacity]);
        await saveRiderLocation(id, {
          lat: near.data.lat + i * 0.0002,
          lng: near.data.lng + i * 0.0002,
          timestamp: Date.now()
        });
        riders.push({ id, token: app.jwt.sign({ sub: id, role: "rider" }), capacity });
      }
      for (let i = 0; i < restaurantsCount; i++) {
        const result = await client.query<{ id: string }>("INSERT INTO actors (role) VALUES ('restaurant') RETURNING id");
        const id = result.rows[0]!.id;
        await client.query(
          "INSERT INTO restaurants (actor_id, latitude, longitude) VALUES ($1, $2, $3)",
          [id, near.data.lat - 0.001 - i * 0.0001, near.data.lng - 0.001]
        );
        restaurants.push({ id, token: app.jwt.sign({ sub: id, role: "restaurant" }) });
      }
      for (let i = 0; i < customersCount; i++) {
        const result = await client.query<{ id: string }>("INSERT INTO actors (role) VALUES ('customer') RETURNING id");
        const id = result.rows[0]!.id;
        customers.push({ id, token: app.jwt.sign({ sub: id, role: "customer" }) });
      }
    });
    return reply.code(201).send({ riders, restaurants, customers });
  });

  app.post("/api/orders", async (request, reply) => {
    await app.authenticate(request, reply);
    if (request.user.role !== "customer" && request.user.role !== "admin") {
      fail(403, "FORBIDDEN", "Only customers or admins can create orders");
    }
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || !key.trim()) {
      fail(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required");
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const total = Number(body.total);
    if (!Number.isSafeInteger(total) || total <= 0) {
      fail(400, "VALIDATION_ERROR", "A positive integer total in minor currency units is required");
    }
    const coordinates = deliveryCoordinates(body);
    const customerId =
      request.user.role === "admin" && typeof body.customer_id === "string"
        ? body.customer_id
        : request.user.sub;
    let restaurantId = typeof body.restaurant_id === "string" ? body.restaurant_id : null;
    if (!restaurantId) {
      const first = await query<{ actor_id: string }>(
        "SELECT actor_id FROM restaurants ORDER BY actor_id LIMIT 1"
      );
      restaurantId = first.rows[0]?.actor_id ?? null;
    }
    if (!restaurantId) fail(400, "VALIDATION_ERROR", "A restaurant is required");

    const requestHash = hashRequest({ ...body, customer_id: customerId });
    const result = await withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [request.user.sub, key]);
      const existing = await client.query<{ order_id: string; request_hash: string }>(
        "SELECT order_id, request_hash FROM idempotency_keys WHERE actor_id = $1 AND key = $2",
        [request.user.sub, key]
      );
      if (existing.rows[0]) {
        if (existing.rows[0].request_hash !== requestHash) {
          fail(409, "IDEMPOTENCY_KEY_CONFLICT", "The same key was used with a different request");
        }
        const order = await client.query(
          "SELECT id, status, total, payment_status, assigned_rider_id FROM orders WHERE id = $1",
          [existing.rows[0].order_id]
        );
        return { order: order.rows[0], created: false };
      }
      const order = await client.query(
        `INSERT INTO orders
         (customer_id, restaurant_id, status, payment_status, total, delivery_latitude, delivery_longitude)
         VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4, $5)
         RETURNING id, status, total, payment_status, assigned_rider_id`,
        [customerId, restaurantId, Math.round(total), coordinates.lat, coordinates.lng]
      );
      await client.query(
        "INSERT INTO idempotency_keys (actor_id, key, request_hash, order_id) VALUES ($1, $2, $3, $4)",
        [request.user.sub, key, requestHash, order.rows[0].id]
      );
      await client.query(
        "INSERT INTO order_events (order_id, to_status, actor_id, details) VALUES ($1, 'PLACED', $2, '{}'::jsonb)",
        [order.rows[0].id, request.user.sub]
      );
      return { order: order.rows[0], created: true };
    });
    return reply.code(result.created ? 201 : 200).send(result.order);
  });

  app.post("/api/orders/:id/status", async (request, reply) => {
    await app.authenticate(request, reply);
    const params = request.params as { id: string };
    const body = (request.body ?? {}) as { status?: OrderStatus };
    if (!body.status) fail(400, "VALIDATION_ERROR", "status is required");
    const nextStatus = body.status;

    const result = await withTransaction(async (client) => {
      const found = await client.query<{
        id: string; customer_id: string; restaurant_id: string;
        assigned_rider_id: string | null; status: OrderStatus;
        payment_status: "PENDING" | "SUCCEEDED"; total: string;
      }>("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [params.id]);
      const order = found.rows[0];
      if (!order) fail(404, "NOT_FOUND", "Order not found");

      if (request.user.role !== "admin") {
        if (nextStatus === "CANCELLED") {
          if (order.customer_id !== request.user.sub && order.restaurant_id !== request.user.sub) {
            fail(403, "FORBIDDEN", "You may not cancel this order");
          }
        } else if (["ACCEPTED", "READY"].includes(nextStatus)) {
          if (order.restaurant_id !== request.user.sub) {
            fail(403, "FORBIDDEN", "Only the restaurant may set this status");
          }
        } else if (["PICKED_UP", "DELIVERED"].includes(nextStatus)) {
          if (order.assigned_rider_id !== request.user.sub) {
            fail(403, "FORBIDDEN", "Only the assigned rider may set this status");
          }
        }
      }
      if (nextStatus === "ACCEPTED" && order.payment_status !== "SUCCEEDED") {
        fail(402, "PAYMENT_REQUIRED", "Payment must succeed before acceptance");
      }
      validateTransition(order.status, nextStatus);
      await client.query("UPDATE orders SET status = $1, updated_at = now() WHERE id = $2", [nextStatus, params.id]);
      await client.query(
        "INSERT INTO order_events (order_id, from_status, to_status, actor_id, details) VALUES ($1, $2, $3, $4, '{}'::jsonb)",
        [params.id, order.status, nextStatus, request.user.sub]
      );
      if (nextStatus === "CANCELLED") {
        await client.query(
          "UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'PENDING'",
          [params.id]
        );
        await client.query(
          `UPDATE riders r SET reserved_slots = GREATEST(r.reserved_slots - 1, 0)
           WHERE actor_id = (
             SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'CANCELLED'
             ORDER BY created_at DESC LIMIT 1
           )`,
          [params.id]
        );
      }
      return { id: order.id, status: nextStatus, total: Number(order.total) };
    });
    await publishTracking(params.id, { type: "status", status: nextStatus });
    if (nextStatus === "READY") await enqueueDispatch(params.id);
    return reply.send(result);
  });

  app.post("/api/riders/:id/location", async (request, reply) => {
    await app.authenticate(request, reply);
    const params = request.params as { id: string };
    assertActorId(request, params.id);
    if (request.user.role !== "rider" && request.user.role !== "admin") {
      fail(403, "FORBIDDEN", "Only riders may publish locations");
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const parsed = coordinateSchema.safeParse({ lat: body.lat ?? body.latitude, lng: body.lng ?? body.longitude });
    if (!parsed.success) fail(400, "VALIDATION_ERROR", "Valid latitude and longitude are required");
    const timestampValue =
      typeof body.timestamp === "number" ? body.timestamp :
      typeof body.timestamp === "string" ? Date.parse(body.timestamp) :
      Date.now();
    const timestamp = timestampValue > 0 && timestampValue < 1_000_000_000_000
      ? timestampValue * 1000
      : timestampValue;
    if (!Number.isFinite(timestamp) || timestamp < Date.now() - 60_000 || timestamp > Date.now() + 30_000) {
      fail(400, "INVALID_LOCATION_TIMESTAMP", "Location timestamp must be current and within 30 seconds in the future");
    }
    const updated = await saveRiderLocation(params.id, {
      lat: parsed.data.lat,
      lng: parsed.data.lng,
      timestamp
    });
    if (!updated) fail(409, "STALE_LOCATION", "A newer location has already been received");
    await dispatchNearbyReadyOrders(parsed.data.lat, parsed.data.lng);
    const assigned = await query<{ id: string }>(
      `SELECT id FROM orders
       WHERE assigned_rider_id = $1 AND status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
      [params.id]
    );
    for (const order of assigned.rows) {
      const destination = await query<{ delivery_latitude: number; delivery_longitude: number; status: string }>(
        "SELECT delivery_latitude, delivery_longitude, status FROM orders WHERE id = $1",
        [order.id]
      );
      const row = destination.rows[0];
      if (!row) continue;
      const distance = distanceMeters(parsed.data, {
        lat: row.delivery_latitude,
        lng: row.delivery_longitude
      });
      await publishTracking(order.id, {
        type: "location",
        status: row.status,
        lat: parsed.data.lat,
        lng: parsed.data.lng,
        eta_minutes: estimateEtaMinutes(distance)
      });
    }
    return reply.send({ status: "updated" });
  });

  app.get("/api/riders/:id/offers", async (request, reply) => {
    await app.authenticate(request, reply);
    const params = request.params as { id: string };
    assertActorId(request, params.id);
    const result = await query<{ offer_id: string; order_id: string }>(
      `SELECT id AS offer_id, order_id FROM offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()
       ORDER BY created_at`,
      [params.id]
    );
    return reply.send({ offers: result.rows });
  });

    app.post("/api/riders/:id/offers/:offerId/accept", async (request, reply) => {
      await app.authenticate(request, reply);
      const params = request.params as { id: string; offerId: string };
      assertActorId(request, params.id);
      if (request.user.role !== "rider" && request.user.role !== "admin") {
        fail(403, "FORBIDDEN", "Only riders can accept offers");
      }

      const acceptance = await withTransaction(async (client) => {
        const lookup = await client.query<{ order_id: string; rider_id: string }>(
          "SELECT order_id, rider_id FROM offers WHERE id = $1",
          [params.offerId]
        );
        const candidate = lookup.rows[0];
        if (!candidate) fail(404, "NOT_FOUND", "Offer not found");
        if (candidate.rider_id !== params.id) {
          fail(403, "FORBIDDEN", "This offer belongs to another rider");
        }
        const order = await client.query<{ status: string; assigned_rider_id: string | null }>(
          "SELECT status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE",
          [candidate.order_id]
        );
        if (!order.rows[0] || order.rows[0].status !== "READY" || order.rows[0].assigned_rider_id) {
          fail(409, "ORDER_NOT_AVAILABLE", "The order is no longer available");
        }
        const found = await client.query<{
          id: string; order_id: string; rider_id: string; status: string; expires_at: Date;
        }>("SELECT * FROM offers WHERE id = $1 FOR UPDATE", [params.offerId]);
        const offer = found.rows[0];
        if (!offer) fail(404, "NOT_FOUND", "Offer not found");
        if (offer.rider_id !== params.id) fail(403, "FORBIDDEN", "This offer belongs to another rider");
        if (offer.status !== "PENDING") fail(409, "OFFER_NOT_ACTIVE", "This offer is no longer active");
        if (offer.expires_at.getTime() <= Date.now()) {
          await client.query(
            "UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1",
            [offer.id]
          );
          await client.query(
            "UPDATE riders SET reserved_slots = GREATEST(reserved_slots - 1, 0) WHERE actor_id = $1",
            [params.id]
          );
          await client.query(
            `INSERT INTO order_events (order_id, to_status, details)
             VALUES ($1, 'READY', $2::jsonb)`,
            [offer.order_id, JSON.stringify({ offer_expired: offer.id })]
          );
          return { orderId: offer.order_id, expired: true };
        }
        const rider = await client.query<{ capacity: number }>(
          "SELECT capacity FROM riders WHERE actor_id = $1 FOR UPDATE",
          [params.id]
        );
        const active = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM orders
           WHERE assigned_rider_id = $1 AND status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
          [params.id]
        );
        if (!rider.rows[0] || Number(active.rows[0]?.count ?? 0) >= rider.rows[0].capacity) {
          fail(409, "RIDER_CAPACITY_FULL", "The rider cannot accept another order");
        }
        await client.query("UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1", [offer.id]);
        await client.query(
          "UPDATE riders SET reserved_slots = GREATEST(reserved_slots - 1, 0) WHERE actor_id = $1",
          [params.id]
        );
        await client.query(
          "UPDATE orders SET assigned_rider_id = $1, status = 'ACCEPTED', updated_at = now() WHERE id = $2",
          [params.id, offer.order_id]
        );
        await client.query(
          "INSERT INTO order_events (order_id, from_status, to_status, actor_id, details) VALUES ($1, 'READY', 'ACCEPTED', $2, $3::jsonb)",
          [offer.order_id, params.id, JSON.stringify({ offer_id: offer.id })]
        );
        return { orderId: offer.order_id, expired: false };
      });

      if (acceptance.expired) {
        await enqueueDispatch(acceptance.orderId);
        fail(410, "OFFER_EXPIRED", "This offer has expired");
      }
      await publishTracking(acceptance.orderId, { type: "status", status: "ACCEPTED" });
      return reply.send({ status: "accepted", offer_id: params.offerId });
    });

    app.get("/api/orders/:id", async (request, reply) => {
      await app.authenticate(request, reply);
      const params = request.params as { id: string };
      const found = await query<{
        id: string; customer_id: string; restaurant_id: string; assigned_rider_id: string | null;
        status: string; total: string | number; payment_status: string;
      }>(
        "SELECT id, customer_id, restaurant_id, assigned_rider_id, status, total, payment_status FROM orders WHERE id = $1",
        [params.id]
      );
      const order = found.rows[0];
      if (!order) fail(404, "NOT_FOUND", "Order not found");
      if (
        request.user.role !== "admin" &&
        request.user.sub !== order.customer_id &&
        request.user.sub !== order.restaurant_id &&
        request.user.sub !== order.assigned_rider_id
      ) {
        fail(403, "FORBIDDEN", "You may not view this order");
      }
      return reply.send({
        id: order.id,
        status: order.status,
        total: Number(order.total),
        payment_status: order.payment_status,
        assigned_rider_id: order.assigned_rider_id
      });
    });

    app.get("/api/orders/:id/track", async (request, reply) => {
      await app.authenticate(request, reply);
      const params = request.params as { id: string };
      const found = await query<{
        customer_id: string; restaurant_id: string; assigned_rider_id: string | null;
      }>(
        "SELECT customer_id, restaurant_id, assigned_rider_id FROM orders WHERE id = $1",
        [params.id]
      );
      const order = found.rows[0];
      if (!order) fail(404, "NOT_FOUND", "Order not found");
      if (
        request.user.role !== "admin" &&
        request.user.sub !== order.customer_id &&
        request.user.sub !== order.restaurant_id &&
        request.user.sub !== order.assigned_rider_id
      ) {
        fail(403, "FORBIDDEN", "You may not track this order");
      }

      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no"
      });
      const write = (event: unknown) => reply.raw.write(`event: tracking\ndata: ${JSON.stringify(event)}\n\n`);
      write(await trackingSnapshot(params.id));
      const subscription = subscribeTracking(params.id);
      await subscription.subscriber.subscribe(subscription.channel);
      subscription.subscriber.on("message", (_channel: string, message: string) => write(JSON.parse(message)));
      const heartbeat = setInterval(() => reply.raw.write(": heartbeat\n\n"), 15_000);
      request.raw.on("close", () => {
        clearInterval(heartbeat);
        subscription.subscriber.unsubscribe(subscription.channel);
        subscription.subscriber.quit().catch(() => undefined);
      });
    });

    app.post("/api/payments/webhook", async (request, reply) => {
      const signature = request.headers["x-signature"];
      if (typeof signature !== "string") fail(400, "INVALID_SIGNATURE", "Missing webhook signature");
      const timestampMatch = signature.match(/(?:^|,)t=(\d+)(?:,|$)/);
      const versionMatch = signature.match(/(?:^|,)v1=([0-9a-fA-F]{64})(?:,|$)/);
      if (!timestampMatch || !versionMatch) fail(400, "INVALID_SIGNATURE", "Malformed webhook signature");
      const timestamp = Number(timestampMatch[1]);
      if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > config.WEBHOOK_TOLERANCE_SECONDS) {
        fail(400, "STALE_SIGNATURE", "Webhook timestamp is outside the allowed tolerance");
      }
      const rawBody = (request as unknown as { rawBody?: Buffer }).rawBody;
      if (!rawBody) fail(400, "INVALID_SIGNATURE", "Raw request body is unavailable");
      const signedPayload = `${timestamp}.${rawBody.toString("utf8")}`;
      const expected = createHmac("sha256", config.PAYMENT_WEBHOOK_SECRET).update(signedPayload).digest();
      const supplied = Buffer.from(versionMatch[1]!, "hex");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        fail(400, "INVALID_SIGNATURE", "Webhook signature did not verify");
      }

      const body = request.body as {
        id: string; type: string; data: { order_id: string; amount: number };
      };
      if (!body?.id || body.type !== "payment.succeeded" || !body.data?.order_id) {
        fail(400, "VALIDATION_ERROR", "Invalid payment event");
      }
      await withTransaction(async (client) => {
        const order = await client.query<{ id: string; total: string }>(
          "SELECT id, total FROM orders WHERE id = $1 FOR UPDATE",
          [body.data.order_id]
        );
        if (!order.rows[0] || Number(order.rows[0].total) !== Number(body.data.amount)) {
          fail(400, "PAYMENT_MISMATCH", "Payment amount or order did not match");
        }
        const inserted = await client.query(
          `INSERT INTO payment_webhook_events (provider_event_id, order_id)
           VALUES ($1, $2) ON CONFLICT (provider_event_id) DO NOTHING
           RETURNING provider_event_id`,
          [body.id, body.data.order_id]
        );
        if (!inserted.rowCount) return;
        await client.query(
          "UPDATE orders SET payment_status = 'SUCCEEDED', updated_at = now() WHERE id = $1",
          [body.data.order_id]
        );
      });
      return reply.send({ received: true });
    });

    app.post("/api/support/ask", async (request, reply) => {
      await app.authenticate(request, reply);
      const body = (request.body ?? {}) as { question?: string; message?: string; order_id?: string };
      const question = (body.question ?? body.message ?? "").toLowerCase();
      if (!body.order_id) fail(400, "VALIDATION_ERROR", "order_id is required");
      const found = await query<{
        id: string; customer_id: string; restaurant_id: string; assigned_rider_id: string | null;
        status: string; created_at: Date;
      }>(
        "SELECT id, customer_id, restaurant_id, assigned_rider_id, status, created_at FROM orders WHERE id = $1",
        [body.order_id]
      );
      const order = found.rows[0];
      if (!order) fail(404, "NOT_FOUND", "Order not found");
      if (
        request.user.role !== "admin" &&
        request.user.sub !== order.customer_id &&
        request.user.sub !== order.restaurant_id &&
        request.user.sub !== order.assigned_rider_id
      ) {
        fail(403, "FORBIDDEN", "You may not ask about this order");
      }

      if (question.includes("where")) {
        const tracking = await trackingSnapshot(order.id);
        return reply.send({
          answer: `Your order is ${tracking.status}.`,
          data: tracking,
          classification: "none"
        });
      }
      if (question.includes("late") || question.includes("delay")) {
        const events = await query<{ details: unknown; to_status: string; created_at: Date }>(
          "SELECT details, to_status, created_at FROM order_events WHERE order_id = $1 ORDER BY created_at DESC LIMIT 20",
          [order.id]
        );
        const expired = events.rows.find((event) => canonicalJson(event.details).includes("offer_expired"));
        const noRider = events.rows.find((event) => canonicalJson(event.details).includes("no_eligible_rider"));
        let classification = "unknown";
        let answer = "The recorded data does not identify a confirmed delay reason.";
        if (noRider) {
          classification = "no_eligible_rider";
          answer = "The order has no recorded eligible rider.";
        } else if (expired) {
          classification = "offer_timeout";
          answer = "At least one rider offer timed out before an offer was accepted.";
        }
        return reply.send({
          answer,
          classification,
          data: {
            order_id: order.id,
            status: order.status,
            created_at: order.created_at,
            recent_events: events.rows
          }
        });
      }
      return reply.send({
        answer: "I can answer where an order is or why it may be late.",
        classification: "unknown",
        data: { order_id: order.id, status: order.status }
      });
    });
}
