const DEFAULT_REDIS_URL = "redis://localhost:6379";
const DEFAULT_HEALTH_PORT = 3001;

export function getRedisUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.REDIS_URL;
  if (url) return url;
  if (env.NODE_ENV === "production") {
    throw new Error("REDIS_URL must be set in production");
  }
  return DEFAULT_REDIS_URL;
}

export function getHealthPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WORKER_HEALTH_PORT;
  if (raw === undefined || raw === "") return DEFAULT_HEALTH_PORT;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("WORKER_HEALTH_PORT must be an integer between 1 and 65535");
  }
  return port;
}

export function getHealthHost(env: NodeJS.ProcessEnv = process.env): string {
  return env.WORKER_HEALTH_HOST || "0.0.0.0";
}
