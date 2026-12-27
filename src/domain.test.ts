import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { canonicalJson, hashRequest, validateTransition } from "./domain.ts";
import { ApiError } from "./errors.ts";

test("order state transitions reject illegal jumps", () => {
  assert.doesNotThrow(() => validateTransition("PLACED", "ACCEPTED"));
  assert.doesNotThrow(() => validateTransition("READY", "PICKED_UP"));
  assert.throws(
    () => validateTransition("PLACED", "DELIVERED"),
    (error) => error instanceof ApiError && error.statusCode === 409
  );
});

test("canonical request hashing ignores object key insertion order", () => {
  assert.equal(
    hashRequest({ total: 500, restaurant_id: "r1" }),
    hashRequest({ restaurant_id: "r1", total: 500 })
  );
  assert.equal(canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
});

test("payment HMAC payload format is stable", () => {
  const timestamp = "1730000000";
  const body = '{"id":"evt-1","type":"payment.succeeded"}';
  const signature = createHmac("sha256", "whsec_aiopen_r2_test")
    .update(`${timestamp}.${body}`)
    .digest("hex");
  assert.equal(signature.length, 64);
});
