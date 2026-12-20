import Fastify from "fastify";
/**
 * Resolve the interface address for the internal DNS API service.
 * Private sidecar listeners bind to 127.0.0.1 by default; binding to a
 * wildcard or non-loopback interface requires explicit DNS_API_ALLOW_PUBLIC_BIND=1.
 */
export declare function resolveDnsApiBindHost(env?: NodeJS.ProcessEnv): string;
export declare function dnsApiDatabaseReady(): Promise<boolean>;
export declare function createDnsApiApp({ token, logger, }?: {
    token?: string;
    logger?: boolean;
}): Fastify.FastifyInstance<import("http").Server<typeof import("http").IncomingMessage, typeof import("http").ServerResponse>, import("http").IncomingMessage, import("http").ServerResponse<import("http").IncomingMessage>, Fastify.FastifyBaseLogger, Fastify.FastifyTypeProviderDefault> & PromiseLike<Fastify.FastifyInstance<import("http").Server<typeof import("http").IncomingMessage, typeof import("http").ServerResponse>, import("http").IncomingMessage, import("http").ServerResponse<import("http").IncomingMessage>, Fastify.FastifyBaseLogger, Fastify.FastifyTypeProviderDefault>> & {
    __linterBrands: "SafePromiseLike";
};
export declare function startDnsApi(): Promise<Fastify.FastifyInstance<import("http").Server<typeof import("http").IncomingMessage, typeof import("http").ServerResponse>, import("http").IncomingMessage, import("http").ServerResponse<import("http").IncomingMessage>, Fastify.FastifyBaseLogger, Fastify.FastifyTypeProviderDefault>>;
//# sourceMappingURL=index.d.ts.map