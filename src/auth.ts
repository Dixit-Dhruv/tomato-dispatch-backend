import fastifyJwt from "@fastify/jwt";
import fp from "fastify-plugin";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "./config.ts";
import { ApiError } from "./errors.ts";

export type ActorRole = "customer" | "restaurant" | "rider" | "admin";

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; role: ActorRole };
    user: { sub: string; role: ActorRole };
  }
}

declare module "fastify" {
  interface FastifyInstance {
    authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void>;
    requireRole(...roles: ActorRole[]): (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

export default fp(async (app) => {
  await app.register(fastifyJwt, { secret: config.JWT_SECRET });

  app.decorate("authenticate", async function (request: FastifyRequest) {
    try {
      await request.jwtVerify();
    } catch {
      throw new ApiError(401, "UNAUTHORIZED", "A valid bearer token is required");
    }
  });

  app.decorate("requireRole", (...roles: ActorRole[]) => async function (request: FastifyRequest) {
    if (!roles.includes(request.user.role)) {
      throw new ApiError(403, "FORBIDDEN", "You do not have permission to perform this action");
    }
  });
});

export function assertActorId(request: FastifyRequest, id: string): void {
  if (request.user.sub !== id && request.user.role !== "admin") {
    throw new ApiError(403, "FORBIDDEN", "You may only access your own resources");
  }
}
