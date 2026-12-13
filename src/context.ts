// In hosted (HTTP) mode each request runs as one signed-in user. Tools read the user's Google client from here
// instead of the local token file.
import { AsyncLocalStorage } from "node:async_hooks";
import type { OAuth2Client } from "google-auth-library";

export interface RequestUser {
  /** Stable ID of the user in the connector's store (Google subject). */
  userId: string;
  email: string;
  auth: OAuth2Client;
  scopes: string[];
  channel: { id: string; title: string } | null;
  signedInAt: string;
}

export const requestContext = new AsyncLocalStorage<RequestUser>();

export const hosted = () => process.env.MCP_TRANSPORT === "http";
export const currentUser = () => requestContext.getStore();
