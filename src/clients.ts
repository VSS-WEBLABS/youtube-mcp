import { youtube, type youtube_v3 } from "@googleapis/youtube";
import { youtubeAnalytics, type youtubeAnalytics_v2 } from "@googleapis/youtubeanalytics";
import { youtubereporting, type youtubereporting_v1 } from "@googleapis/youtubereporting";
import type { OAuth2Client } from "google-auth-library";
import { getAuth } from "./auth.js";

let yt: { auth: OAuth2Client; client: youtube_v3.Youtube } | null = null;
let ya: { auth: OAuth2Client; client: youtubeAnalytics_v2.Youtubeanalytics } | null = null;
let yr: { auth: OAuth2Client; client: youtubereporting_v1.Youtubereporting } | null = null;

export function data(): youtube_v3.Youtube {
  const auth = getAuth();
  if (yt?.auth !== auth) yt = { auth, client: youtube({ version: "v3", auth: auth as any }) };
  return yt.client;
}

export function analytics(): youtubeAnalytics_v2.Youtubeanalytics {
  const auth = getAuth();
  if (ya?.auth !== auth) ya = { auth, client: youtubeAnalytics({ version: "v2", auth: auth as any }) };
  return ya.client;
}

export function reporting(): youtubereporting_v1.Youtubereporting {
  const auth = getAuth();
  if (yr?.auth !== auth) yr = { auth, client: youtubereporting({ version: "v1", auth: auth as any }) };
  return yr.client;
}

export type { youtube_v3, youtubeAnalytics_v2, youtubereporting_v1 };
