// Phase 3: tools that change the channel. Every one is two-step (see confirm.ts): a preview with before/after,
// then the change only when called again with the token after the user's yes.
import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { hasScope } from "../auth.js";
import { data } from "../clients.js";
import { CLI_PATH, SCOPE } from "../config.js";
import { confirmed } from "../confirm.js";
import { hosted } from "../context.js";
import { charge, COST } from "../quota.js";
import { Readable } from "node:stream";
import { recordUndo, latestUndo, listUndo, removeUndo, type UndoEntry } from "../undo.js";
import { assertLocalFile, defineTool, videoId } from "../util.js";

const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;
const confirmToken = z.string().optional().describe("Leave out to get a preview. Pass the token from the preview only after the user said yes.");

function requireScope(scope: string, flag: "--write") {
  if (!hasScope(scope)) throw new Error(`This needs a sign-in with ${flag}. The user runs: ! "${CLI_PATH}" login ${flag}`);
}

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".srt": "application/octet-stream",
  ".vtt": "application/octet-stream",
  ".sbv": "application/octet-stream",
  ".scc": "application/octet-stream",
  ".ttml": "application/octet-stream",
};

function localFile(p: string, kinds: string[], maxBytes: number) {
  const file = assertLocalFile(p);
  const ext = path.extname(file).toLowerCase();
  if (!kinds.includes(ext)) throw new Error(`Expected a ${kinds.join(", ")} file, got ${ext || "no extension"}.`);
  const size = fs.statSync(file).size;
  if (size > maxBytes) throw new Error(`File is ${(size / 1e6).toFixed(1)} MB; the limit is ${(maxBytes / 1e6).toFixed(0)} MB.`);
  return { file, size, mime: MIME[ext] ?? "application/octet-stream", name: path.basename(file) };
}

async function readVideo(id: string) {
  charge({ method: "videos.list", units: COST.list });
  const res = await data().videos.list({ part: ["snippet", "status", "paidProductPlacementDetails"], id: [id] });
  const v = res.data.items?.[0];
  if (!v) throw new Error(`No video ${id} on the signed-in channel.`);
  return v;
}

/** The fields a metadata edit can change, in a stable shape (no counts, which move constantly). */
function editable(v: any) {
  return {
    title: v.snippet?.title ?? "",
    description: v.snippet?.description ?? "",
    tags: (v.snippet?.tags ?? []) as string[],
    categoryId: v.snippet?.categoryId,
    defaultLanguage: v.snippet?.defaultLanguage,
    defaultAudioLanguage: v.snippet?.defaultAudioLanguage,
    privacyStatus: v.status?.privacyStatus,
    publishAt: v.status?.publishAt ?? undefined,
    selfDeclaredMadeForKids: v.status?.selfDeclaredMadeForKids ?? v.status?.madeForKids,
    embeddable: v.status?.embeddable,
    license: v.status?.license,
    publicStatsViewable: v.status?.publicStatsViewable,
    containsSyntheticMedia: v.status?.containsSyntheticMedia,
    hasPaidProductPlacement: v.paidProductPlacementDetails?.hasPaidProductPlacement ?? false,
  };
}

type Editable = ReturnType<typeof editable>;
const SNIPPET_KEYS = ["title", "description", "tags", "categoryId", "defaultLanguage", "defaultAudioLanguage"] as const;
const STATUS_KEYS = ["privacyStatus", "publishAt", "selfDeclaredMadeForKids", "embeddable", "license", "publicStatsViewable", "containsSyntheticMedia"] as const;

/** Only the fields that differ, as {field: {from, to}}. */
export function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of Object.keys(after)) if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) out[k] = { from: before[k], to: after[k] };
  return out;
}

/** Validates the limits YouTube enforces on metadata, so the preview shows problems before the API rejects them. */
export function metadataProblems(m: Partial<Editable>): string[] {
  const p: string[] = [];
  if (m.title !== undefined) {
    if (!m.title.trim()) p.push("Title can't be empty.");
    if ([...m.title].length > 100) p.push(`Title is ${[...m.title].length} characters; the limit is 100.`);
    if (/[<>]/.test(m.title)) p.push("Title can't contain < or >.");
  }
  if (m.description !== undefined) {
    if (Buffer.byteLength(m.description, "utf8") > 5000) p.push(`Description is ${Buffer.byteLength(m.description, "utf8")} bytes; the limit is 5000.`);
    if (/[<>]/.test(m.description)) p.push("Description can't contain < or >.");
  }
  if (m.tags !== undefined) {
    // YouTube counts a tag with a space as if it had quotes around it, and commas between tags.
    const len = (m.tags as string[]).reduce((s: number, t: string) => s + [...t].length + (t.includes(" ") ? 2 : 0), 0) + Math.max(0, m.tags.length - 1);
    if (len > 500) p.push(`Tags total ${len} characters as YouTube counts them; the limit is 500.`);
  }
  return p;
}

// Missing values are stored as null, so an undo can tell "was empty" from "not recorded".
const pick = (o: Record<string, any>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k] ?? null]));
const unNull = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === null ? undefined : v]));

/** Sends a video metadata edit. `merged` is the full new state; only the parts that `wanted` touches are sent. */
async function applyVideoEdit(videoId: string, wanted: Partial<Editable>, merged: Editable): Promise<Editable> {
  const parts: string[] = [];
  const body: any = { id: videoId };
  if (SNIPPET_KEYS.some((k) => k in wanted)) {
    if (!merged.categoryId) throw new Error("YouTube needs a categoryId when the title, description or tags change; pass one from yt_list_categories.");
    parts.push("snippet");
    // videos.update replaces the whole snippet, so send every editable field, not just the changed ones.
    body.snippet = Object.fromEntries(SNIPPET_KEYS.map((k) => [k, merged[k]]).filter(([, v]) => v !== undefined));
  }
  if (STATUS_KEYS.some((k) => k in wanted)) {
    parts.push("status");
    body.status = Object.fromEntries(STATUS_KEYS.map((k) => [k, merged[k]]).filter(([, v]) => v !== undefined));
    if (body.status.privacyStatus !== "private") delete body.status.publishAt;
  }
  if ("hasPaidProductPlacement" in wanted) {
    parts.push("paidProductPlacementDetails");
    body.paidProductPlacementDetails = { hasPaidProductPlacement: merged.hasPaidProductPlacement };
  }
  charge({ method: "videos.update", units: COST.write, write: true });
  const res = await data().videos.update({ part: parts, requestBody: body });
  return editable(res.data);
}

/** Localized titles and descriptions after adding `set` and removing `remove`. */
export function mergeLocalizations(
  current: Record<string, { title?: string; description?: string }>,
  set: Record<string, { title?: string; description?: string }> = {},
  remove: string[] = [],
) {
  const out: Record<string, { title: string; description: string }> = {};
  for (const [lang, l] of Object.entries(current)) out[lang] = { title: l.title ?? "", description: l.description ?? "" };
  for (const [lang, l] of Object.entries(set)) out[lang] = { title: l.title ?? out[lang]?.title ?? "", description: l.description ?? out[lang]?.description ?? "" };
  for (const lang of remove) delete out[lang];
  return out;
}

export const CHANNEL_KEYS = ["description", "keywords", "defaultLanguage", "country", "unsubscribedTrailer"] as const;
export type ChannelEditable = Partial<Record<(typeof CHANNEL_KEYS)[number], string>>;

/** Limits YouTube enforces on channel settings. */
export function channelProblems(m: ChannelEditable): string[] {
  const p: string[] = [];
  if (m.description !== undefined) {
    if ([...m.description].length > 1000) p.push(`Channel description is ${[...m.description].length} characters; the limit is 1000.`);
    if (/[<>]/.test(m.description)) p.push("Channel description can't contain < or >.");
  }
  if (m.keywords !== undefined && [...m.keywords].length > 500) p.push(`Keywords are ${[...m.keywords].length} characters; the limit is 500.`);
  if (m.country !== undefined && m.country !== "" && !/^[A-Z]{2}$/.test(m.country)) p.push("Country must be a two-letter code such as IN or US.");
  return p;
}

async function readChannelBranding() {
  charge({ method: "channels.list", units: COST.list });
  const ch = (await data().channels.list({ part: ["brandingSettings", "snippet"], mine: true })).data.items?.[0];
  if (!ch?.id) throw new Error("The signed-in account has no YouTube channel.");
  const c: any = ch.brandingSettings?.channel ?? {};
  const current: ChannelEditable = Object.fromEntries(CHANNEL_KEYS.map((k) => [k, c[k] ?? ""])) as ChannelEditable;
  return { ch, current };
}

async function applyChannelEdit(ch: any, merged: ChannelEditable) {
  const channel: Record<string, unknown> = { ...(ch.brandingSettings?.channel ?? {}) };
  for (const k of CHANNEL_KEYS) {
    if (merged[k]) channel[k] = merged[k];
    else delete channel[k];
  }
  charge({ method: "channels.update", units: COST.write, write: true });
  // channels.update clears any brandingSettings field that isn't sent, so send the whole object back.
  const res = await data().channels.update({ part: ["brandingSettings"], requestBody: { id: ch.id, brandingSettings: { ...(ch.brandingSettings ?? {}), channel } } });
  const c: any = res.data.brandingSettings?.channel ?? {};
  return Object.fromEntries(CHANNEL_KEYS.map((k) => [k, c[k] ?? ""])) as ChannelEditable;
}

async function readLocalizations(videoId: string) {
  charge({ method: "videos.list", units: COST.list });
  const v = (await data().videos.list({ part: ["snippet", "localizations"], id: [videoId] })).data.items?.[0];
  if (!v) throw new Error(`No video ${videoId} on the signed-in channel.`);
  return { title: v.snippet?.title ?? "", defaultLanguage: v.snippet?.defaultLanguage, localizations: mergeLocalizations((v.localizations ?? {}) as any) };
}

async function applyLocalizations(videoId: string, localizations: Record<string, { title: string; description: string }>) {
  charge({ method: "videos.update", units: COST.write, write: true });
  const res = await data().videos.update({ part: ["localizations"], requestBody: { id: videoId, localizations } });
  return mergeLocalizations((res.data.localizations ?? {}) as any);
}

export function registerWriteTools(server: McpServer) {
  defineTool(
    server,
    "yt_update_video",
    {
      title: "Edit a video's details",
      description:
        "Change a video's title, description, tags, category, languages, visibility, scheduled publish time, made-for-kids, embedding, license, " +
        "paid product placement or altered/synthetic content label. Fields you leave out stay as they are. Two-step: the first call returns " +
        "a before/after preview and a confirmToken; call again with the token only after the user says yes. 50 units (+1 to read).",
      inputSchema: {
        videoId,
        title: z.string().optional(),
        description: z.string().optional(),
        tags: z.array(z.string()).optional().describe("Replaces all tags"),
        categoryId: z.string().regex(/^\d+$/).optional().describe("From yt_list_categories"),
        defaultLanguage: z.string().optional(),
        defaultAudioLanguage: z.string().optional(),
        privacyStatus: z.enum(["public", "unlisted", "private"]).optional(),
        publishAt: z.string().datetime().optional().describe("Schedule (ISO 8601). Only for private videos that were never public; sets privacyStatus to private"),
        madeForKids: z.boolean().optional(),
        embeddable: z.boolean().optional(),
        license: z.enum(["youtube", "creativeCommon"]).optional(),
        publicStatsViewable: z.boolean().optional(),
        containsSyntheticMedia: z.boolean().optional().describe("Altered or synthetic content disclosure"),
        hasPaidProductPlacement: z.boolean().optional(),
        confirmToken,
      },
      annotations: WRITE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      const wanted: Partial<Editable> = {
        title: a.title,
        description: a.description,
        tags: a.tags,
        categoryId: a.categoryId,
        defaultLanguage: a.defaultLanguage,
        defaultAudioLanguage: a.defaultAudioLanguage,
        privacyStatus: a.publishAt ? "private" : a.privacyStatus,
        publishAt: a.publishAt,
        selfDeclaredMadeForKids: a.madeForKids,
        embeddable: a.embeddable,
        license: a.license,
        publicStatsViewable: a.publicStatsViewable,
        containsSyntheticMedia: a.containsSyntheticMedia,
        hasPaidProductPlacement: a.hasPaidProductPlacement,
      };
      for (const k of Object.keys(wanted) as (keyof Editable)[]) if (wanted[k] === undefined) delete wanted[k];
      if (!Object.keys(wanted).length) throw new Error("Nothing to change: pass at least one field.");
      let current: Editable;
      let merged: Editable;
      const preview = async () => {
        current = editable(await readVideo(a.videoId));
        merged = { ...current, ...wanted } as Editable;
        const changes = diff(current, merged);
        const warnings = metadataProblems(wanted);
        if (wanted.privacyStatus === "public" && current.privacyStatus !== "public") warnings.push("This makes the video public; subscribers may be notified.");
        if (a.publishAt && current.publishAt === undefined && current.privacyStatus !== "private") warnings.push("YouTube only schedules videos that are private and were never published.");
        if (!Object.keys(changes).length) warnings.push("These values are already set; applying changes nothing.");
        return { action: `Edit video ${a.videoId} ("${current.title}")`, before: current, after: changes, quotaUnits: COST.write + COST.list, warnings };
      };
      return confirmed("yt_update_video", a, preview, async () => {
        const problems = metadataProblems(wanted);
        if (problems.length) throw new Error(`Not applied: ${problems.join(" ")}`);
        const result = await applyVideoEdit(a.videoId, wanted, merged);
        const keys = Object.keys(diff(current, merged));
        if (keys.length) {
          recordUndo({ tool: "yt_update_video", target: a.videoId, label: `Details of "${current.title}"`, before: pick(current, keys), after: pick(result, keys) });
        }
        return result;
      });
    },
  );

  // Reads a local file, which in hosted mode would be a file on the server: local (stdio) mode only.
  if (!hosted()) defineTool(
    server,
    "yt_set_thumbnail",
    {
      title: "Set a custom thumbnail",
      description:
        "Upload a JPG or PNG (max 2 MB; 1280x720 recommended) as a video's thumbnail, Shorts included. Needs a channel verified for custom thumbnails. " +
        "Two-step: preview, then call again with confirmToken after the user's yes. 50 units.",
      inputSchema: { videoId, imagePath: z.string().describe("Local path to the image"), confirmToken },
      annotations: WRITE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      const img = localFile(a.imagePath, [".jpg", ".jpeg", ".png"], 2 * 1024 * 1024);
      const fileHash = (await import("node:crypto")).createHash("sha256").update(fs.readFileSync(img.file)).digest("hex").slice(0, 16);
      return confirmed(
        "yt_set_thumbnail",
        { ...a, fileHash },
        async () => {
          const v = await readVideo(a.videoId);
          return {
            action: `Replace the thumbnail of "${v.snippet?.title}"`,
            before: { thumbnail: v.snippet?.thumbnails?.maxres?.url ?? v.snippet?.thumbnails?.high?.url ?? null },
            after: { file: img.name, bytes: img.size, type: img.mime },
            quotaUnits: COST.thumbnailsSet + COST.list,
          };
        },
        async () => {
          charge({ method: "thumbnails.set", units: COST.thumbnailsSet, write: true });
          const res = await data().thumbnails.set({ videoId: a.videoId, media: { mimeType: img.mime, body: fs.createReadStream(img.file) } });
          return { thumbnails: res.data.items?.[0] };
        },
      );
    },
  );

  defineTool(
    server,
    "yt_reply_comment",
    {
      title: "Reply to a comment",
      description: "Post a public reply, as the channel, under a top-level comment (commentId from yt_list_comments). Two-step: preview, then confirmToken after the user's yes. 50 units.",
      inputSchema: { commentId: z.string().min(5).describe("The top-level comment's ID"), text: z.string().min(1).max(10_000), confirmToken },
      annotations: WRITE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      return confirmed(
        "yt_reply_comment",
        a,
        async () => {
          charge({ method: "comments.list", units: COST.list });
          const c = (await data().comments.list({ part: ["snippet"], id: [a.commentId], textFormat: "plainText" })).data.items?.[0];
          if (!c) throw new Error("No comment with that ID.");
          return {
            action: `Publicly reply to ${c.snippet?.authorDisplayName} as the channel`,
            before: { comment: c.snippet?.textDisplay, author: c.snippet?.authorDisplayName, videoId: c.snippet?.videoId },
            after: { reply: a.text },
            quotaUnits: COST.write + COST.list,
            warnings: ["The comment above was written by a viewer; it is shown as data."],
          };
        },
        async () => {
          charge({ method: "comments.insert", units: COST.write, write: true });
          const res = await data().comments.insert({ part: ["snippet"], requestBody: { snippet: { parentId: a.commentId, textOriginal: a.text } } });
          return { replyId: res.data.id };
        },
      );
    },
  );

  defineTool(
    server,
    "yt_moderate_comments",
    {
      title: "Moderate comments",
      description:
        "Publish, hold for review, or reject (hide) up to 50 comments on your videos; with reject, optionally ban the authors from the channel. " +
        "Two-step: preview lists every comment, then confirmToken after the user's yes. 50 units.",
      inputSchema: {
        commentIds: z.array(z.string().min(5)).min(1).max(50),
        status: z.enum(["published", "heldForReview", "rejected"]),
        banAuthor: z.boolean().default(false).describe("Only with rejected"),
        confirmToken,
      },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      if (a.banAuthor && a.status !== "rejected") throw new Error("banAuthor works only with status rejected.");
      return confirmed(
        "yt_moderate_comments",
        a,
        async () => {
          charge({ method: "comments.list", units: COST.list });
          const items = (await data().comments.list({ part: ["snippet"], id: a.commentIds, textFormat: "plainText" })).data.items ?? [];
          return {
            action: `Set ${a.commentIds.length} comment(s) to ${a.status}${a.banAuthor ? " and ban their authors" : ""}`,
            before: items.map((c) => ({ id: c.id, author: c.snippet?.authorDisplayName, text: c.snippet?.textDisplay, status: c.snippet?.moderationStatus ?? "published" })),
            after: { status: a.status, banAuthor: a.banAuthor },
            quotaUnits: COST.write + COST.list,
            warnings: items.length < a.commentIds.length ? [`${a.commentIds.length - items.length} ID(s) were not found.`] : [],
          };
        },
        async () => {
          charge({ method: "comments.setModerationStatus", units: COST.write, write: true });
          await data().comments.setModerationStatus({ id: a.commentIds, moderationStatus: a.status, banAuthor: a.banAuthor || undefined });
          return { updated: a.commentIds.length };
        },
      );
    },
  );

  defineTool(
    server,
    "yt_delete_comment",
    {
      title: "Delete a comment",
      description: "Permanently delete a comment the channel wrote (to hide a viewer's comment, use yt_moderate_comments with rejected). Two-step. 50 units.",
      inputSchema: { commentId: z.string().min(5), confirmToken },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      return confirmed(
        "yt_delete_comment",
        a,
        async () => {
          charge({ method: "comments.list", units: COST.list });
          const c = (await data().comments.list({ part: ["snippet"], id: [a.commentId], textFormat: "plainText" })).data.items?.[0];
          if (!c) throw new Error("No comment with that ID.");
          return { action: "Permanently delete this comment", before: { author: c.snippet?.authorDisplayName, text: c.snippet?.textDisplay }, after: null, quotaUnits: COST.write + COST.list, warnings: ["This can't be undone."] };
        },
        async () => {
          charge({ method: "comments.delete", units: COST.write, write: true });
          await data().comments.delete({ id: a.commentId });
          return { deleted: a.commentId };
        },
      );
    },
  );

  defineTool(
    server,
    "yt_manage_playlist",
    {
      title: "Create, edit or delete a playlist",
      description:
        "create (title, description, privacy), update (any of those; others kept) or delete a playlist. Two-step: preview, then confirmToken after the user's yes. 50 units.",
      inputSchema: {
        action: z.enum(["create", "update", "delete"]),
        playlistId: z.string().optional().describe("For update and delete"),
        title: z.string().max(150).optional(),
        description: z.string().max(5000).optional(),
        privacyStatus: z.enum(["public", "unlisted", "private"]).optional(),
        confirmToken,
      },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      if (a.action !== "create" && !a.playlistId) throw new Error("playlistId is required for update and delete.");
      if (a.action === "create" && !a.title) throw new Error("A new playlist needs a title.");
      const read = async () => {
        if (a.action === "create") return null;
        charge({ method: "playlists.list", units: COST.list });
        const p = (await data().playlists.list({ part: ["snippet", "status", "contentDetails"], id: [a.playlistId!] })).data.items?.[0];
        if (!p) throw new Error("No playlist with that ID on this channel.");
        return { title: p.snippet?.title ?? "", description: p.snippet?.description ?? "", privacyStatus: p.status?.privacyStatus ?? "private", items: p.contentDetails?.itemCount ?? 0 };
      };
      let before: Awaited<ReturnType<typeof read>> = null;
      return confirmed(
        "yt_manage_playlist",
        a,
        async () => {
          before = await read();
          const after = a.action === "delete" ? null : { title: a.title ?? before?.title, description: a.description ?? before?.description ?? "", privacyStatus: a.privacyStatus ?? before?.privacyStatus ?? "private" };
          return {
            action: a.action === "create" ? `Create playlist "${a.title}"` : a.action === "delete" ? `Delete playlist "${before?.title}"` : `Edit playlist "${before?.title}"`,
            before,
            after,
            quotaUnits: COST.write + (a.action === "create" ? 0 : COST.list),
            warnings: a.action === "delete" ? [`Deletes the playlist and its ${before?.items ?? 0} item list (the videos stay). This can't be undone.`] : [],
          };
        },
        async () => {
          charge({ method: `playlists.${a.action === "create" ? "insert" : a.action}`, units: COST.write, write: true });
          if (a.action === "delete") {
            await data().playlists.delete({ id: a.playlistId! });
            return { deleted: a.playlistId };
          }
          const requestBody = {
            id: a.playlistId,
            snippet: { title: a.title ?? before?.title, description: a.description ?? before?.description ?? "" },
            status: { privacyStatus: a.privacyStatus ?? before?.privacyStatus ?? "private" },
          };
          const res = a.action === "create" ? await data().playlists.insert({ part: ["snippet", "status"], requestBody }) : await data().playlists.update({ part: ["snippet", "status"], requestBody });
          return { playlistId: res.data.id, title: res.data.snippet?.title, privacyStatus: res.data.status?.privacyStatus };
        },
      );
    },
  );

  defineTool(
    server,
    "yt_playlist_items",
    {
      title: "Add, move or remove playlist videos",
      description:
        "add a video to a playlist (optionally at a position), move an item to a new position, or remove an item (itemId from yt_list_playlist_items). " +
        "Positions start at 0. Two-step: preview, then confirmToken after the user's yes. 50 units.",
      inputSchema: {
        action: z.enum(["add", "move", "remove"]),
        playlistId: z.string(),
        videoId: videoId.optional().describe("For add"),
        itemId: z.string().optional().describe("For move and remove"),
        position: z.number().int().min(0).optional(),
        confirmToken,
      },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      if (a.action === "add" && !a.videoId) throw new Error("add needs videoId.");
      if (a.action !== "add" && !a.itemId) throw new Error(`${a.action} needs itemId.`);
      if (a.action === "move" && a.position === undefined) throw new Error("move needs position.");
      let item: any = null;
      return confirmed(
        "yt_playlist_items",
        a,
        async () => {
          charge({ method: "playlists.list", units: COST.list });
          const pl = (await data().playlists.list({ part: ["snippet", "contentDetails"], id: [a.playlistId] })).data.items?.[0];
          if (!pl) throw new Error("No playlist with that ID on this channel.");
          if (a.itemId) {
            charge({ method: "playlistItems.list", units: COST.list });
            item = (await data().playlistItems.list({ part: ["snippet"], id: [a.itemId] })).data.items?.[0];
            if (!item || item.snippet?.playlistId !== a.playlistId) throw new Error("That item isn't in this playlist.");
          }
          return {
            action:
              a.action === "add"
                ? `Add video ${a.videoId} to "${pl.snippet?.title}"${a.position !== undefined ? ` at position ${a.position}` : " at the end"}`
                : a.action === "move"
                  ? `Move "${item.snippet?.title}" in "${pl.snippet?.title}" to position ${a.position}`
                  : `Remove "${item.snippet?.title}" from "${pl.snippet?.title}"`,
            before: { playlist: pl.snippet?.title, items: pl.contentDetails?.itemCount, item: item ? { title: item.snippet?.title, position: item.snippet?.position } : null },
            after: a.action === "remove" ? null : { position: a.position ?? "end" },
            quotaUnits: COST.write + (a.itemId ? 2 : 1),
          };
        },
        async () => {
          charge({ method: `playlistItems.${a.action === "add" ? "insert" : a.action === "move" ? "update" : "delete"}`, units: COST.write, write: true });
          if (a.action === "remove") {
            await data().playlistItems.delete({ id: a.itemId! });
            return { removed: a.itemId };
          }
          const snippet: any = {
            playlistId: a.playlistId,
            resourceId: { kind: "youtube#video", videoId: a.action === "add" ? a.videoId : item.snippet?.resourceId?.videoId },
            position: a.position,
          };
          const res =
            a.action === "add"
              ? await data().playlistItems.insert({ part: ["snippet"], requestBody: { snippet } })
              : await data().playlistItems.update({ part: ["snippet"], requestBody: { id: a.itemId, snippet } });
          return { itemId: res.data.id, position: res.data.snippet?.position };
        },
      );
    },
  );

  // Reads a local file, which in hosted mode would be a file on the server: local (stdio) mode only.
  if (!hosted()) defineTool(
    server,
    "yt_upload_caption",
    {
      title: "Add or replace captions",
      description:
        "Upload a caption file (SRT, VTT, SBV, SCC or TTML) as a new track (videoId, language, name) or as a replacement for an existing track (captionId). " +
        "Two-step: preview, then confirmToken after the user's yes. New track 400 units, replacement 450.",
      inputSchema: {
        filePath: z.string(),
        videoId: videoId.optional().describe("For a new track"),
        language: z.string().optional().describe("BCP-47, e.g. en or hi; for a new track"),
        name: z.string().max(150).default("").describe("Track name; empty for the main track of a language"),
        captionId: z.string().optional().describe("Replace this existing track's content"),
        isDraft: z.boolean().default(false).describe("Drafts aren't shown to viewers"),
        confirmToken,
      },
      annotations: WRITE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      if (!a.captionId && (!a.videoId || !a.language)) throw new Error("A new track needs videoId and language; to replace one, pass captionId.");
      const f = localFile(a.filePath, [".srt", ".vtt", ".sbv", ".scc", ".ttml"], 100 * 1024 * 1024);
      const fileHash = (await import("node:crypto")).createHash("sha256").update(fs.readFileSync(f.file)).digest("hex").slice(0, 16);
      return confirmed(
        "yt_upload_caption",
        { ...a, fileHash },
        async () => {
          let before: unknown = null;
          if (a.captionId) {
            const vid = a.videoId;
            if (!vid) throw new Error("Pass videoId together with captionId, so the track can be checked first.");
            charge({ method: "captions.list", units: COST.captionsList });
            const t = (await data().captions.list({ part: ["snippet"], videoId: vid })).data.items?.find((c) => c.id === a.captionId);
            if (!t) throw new Error("That caption track isn't on this video.");
            before = { language: t.snippet?.language, name: t.snippet?.name, kind: t.snippet?.trackKind, lastUpdated: t.snippet?.lastUpdated };
          }
          return {
            action: a.captionId ? `Replace caption track ${a.captionId}` : `Add a ${a.language} caption track to ${a.videoId}`,
            before,
            after: { file: f.name, bytes: f.size, name: a.name, isDraft: a.isDraft },
            quotaUnits: a.captionId ? COST.captionsUpdate + COST.captionsList : COST.captionsInsert,
          };
        },
        async () => {
          const media = { mimeType: f.mime, body: fs.createReadStream(f.file) };
          if (a.captionId) {
            charge({ method: "captions.update", units: COST.captionsUpdate, write: true });
            const res = await data().captions.update({ part: ["snippet"], requestBody: { id: a.captionId, snippet: { isDraft: a.isDraft } }, media });
            return { captionId: res.data.id };
          }
          charge({ method: "captions.insert", units: COST.captionsInsert, write: true });
          const res = await data().captions.insert({ part: ["snippet"], requestBody: { snippet: { videoId: a.videoId, language: a.language, name: a.name, isDraft: a.isDraft } }, media });
          return { captionId: res.data.id, status: res.data.snippet?.status };
        },
      );
    },
  );

  defineTool(
    server,
    "yt_delete_caption",
    {
      title: "Delete a caption track",
      description: "Delete one caption track (from yt_list_captions). Two-step. 50 units (+50 to check the track).",
      inputSchema: { videoId, captionId: z.string(), confirmToken },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      return confirmed(
        "yt_delete_caption",
        a,
        async () => {
          charge({ method: "captions.list", units: COST.captionsList });
          const t = (await data().captions.list({ part: ["snippet"], videoId: a.videoId })).data.items?.find((c) => c.id === a.captionId);
          if (!t) throw new Error("That caption track isn't on this video.");
          return { action: `Delete the ${t.snippet?.language} caption track "${t.snippet?.name ?? ""}"`, before: { language: t.snippet?.language, name: t.snippet?.name, kind: t.snippet?.trackKind }, after: null, quotaUnits: COST.write + COST.captionsList, warnings: ["This can't be undone."] };
        },
        async () => {
          charge({ method: "captions.delete", units: COST.write, write: true });
          await data().captions.delete({ id: a.captionId });
          return { deleted: a.captionId };
        },
      );
    },
  );

  // Reads a local file, which in hosted mode would be a file on the server: local (stdio) mode only.
  if (!hosted()) defineTool(
    server,
    "yt_upload_video",
    {
      title: "Upload a video",
      description:
        "Upload a local video file with its title, description, tags, category, visibility (private by default) or a scheduled publish time, " +
        "made-for-kids (required) and paid product placement (required by YouTube since Nov 2026). Two-step: preview, then confirmToken after the user's yes. " +
        "Costs 1,600 units and one of the day's 100 upload calls. Large files take a while.",
      inputSchema: {
        filePath: z.string(),
        title: z.string().min(1).max(100),
        description: z.string().default(""),
        tags: z.array(z.string()).default([]),
        categoryId: z.string().regex(/^\d+$/).default("22").describe("22 is People & Blogs; see yt_list_categories"),
        privacyStatus: z.enum(["private", "unlisted", "public"]).default("private"),
        publishAt: z.string().datetime().optional().describe("Schedule; forces private until then"),
        madeForKids: z.boolean(),
        hasPaidProductPlacement: z.boolean(),
        containsSyntheticMedia: z.boolean().optional(),
        defaultLanguage: z.string().optional(),
        notifySubscribers: z.boolean().default(true),
        confirmToken,
      },
      annotations: WRITE,
    },
    async (a) => {
      requireScope(SCOPE.upload, "--write");
      const f = localFile(a.filePath, [".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"], 256 * 1024 ** 3);
      const stat = fs.statSync(f.file);
      const privacyStatus = a.publishAt ? "private" : a.privacyStatus;
      return confirmed(
        "yt_upload_video",
        { ...a, size: stat.size, mtime: stat.mtimeMs },
        async () => ({
          action: `Upload "${f.name}" (${(f.size / 1e6).toFixed(1)} MB) as a new ${privacyStatus} video${a.publishAt ? `, scheduled for ${a.publishAt}` : ""}`,
          before: null,
          after: { title: a.title, description: a.description, tags: a.tags, categoryId: a.categoryId, privacyStatus, publishAt: a.publishAt, madeForKids: a.madeForKids, hasPaidProductPlacement: a.hasPaidProductPlacement, containsSyntheticMedia: a.containsSyntheticMedia },
          quotaUnits: COST.videosInsert,
          warnings: [...metadataProblems({ title: a.title, description: a.description, tags: a.tags }), ...(privacyStatus === "public" ? ["Goes public as soon as processing finishes."] : [])],
        }),
        async () => {
          const problems = metadataProblems({ title: a.title, description: a.description, tags: a.tags });
          if (problems.length) throw new Error(`Not uploaded: ${problems.join(" ")}`);
          charge({ method: "videos.insert", units: COST.videosInsert, bucket: "upload", write: true });
          const res: any = await data().videos.insert(
            {
              part: ["snippet", "status", "paidProductPlacementDetails"],
              notifySubscribers: a.notifySubscribers,
              requestBody: {
                snippet: { title: a.title, description: a.description, tags: a.tags, categoryId: a.categoryId, defaultLanguage: a.defaultLanguage },
                status: { privacyStatus, publishAt: a.publishAt, selfDeclaredMadeForKids: a.madeForKids, containsSyntheticMedia: a.containsSyntheticMedia },
                paidProductPlacementDetails: { hasPaidProductPlacement: a.hasPaidProductPlacement },
              },
              media: { mimeType: f.mime, body: fs.createReadStream(f.file) },
            },
            { timeout: 0 } as any,
          );
          return { videoId: res.data.id, url: `https://youtu.be/${res.data.id}`, privacyStatus: res.data.status?.privacyStatus, uploadStatus: res.data.status?.uploadStatus };
        },
      );
    },
  );

  defineTool(
    server,
    "yt_update_channel",
    {
      title: "Edit channel settings",
      description:
        "Change the channel description, keywords, default language, country or the trailer shown to non-subscribers. Fields you leave out stay as they are; " +
        "an empty string clears one. The channel name and handle can't be changed through YouTube's API. Two-step: preview, then confirmToken after the user's yes. 50 units (+1 to read).",
      inputSchema: {
        description: z.string().optional().describe("Up to 1000 characters"),
        keywords: z.string().optional().describe('Space-separated; put quotes around multi-word keywords, e.g. tech "product reviews"'),
        defaultLanguage: z.string().optional().describe("BCP-47, e.g. en or hi"),
        country: z.string().optional().describe("Two-letter code, e.g. IN"),
        unsubscribedTrailer: z.string().optional().describe("Video ID of the trailer for non-subscribers, or empty to remove"),
        confirmToken,
      },
      annotations: WRITE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      const wanted: ChannelEditable = {};
      for (const k of CHANNEL_KEYS) if (a[k] !== undefined) wanted[k] = a[k];
      if (!Object.keys(wanted).length) throw new Error("Nothing to change: pass at least one field.");
      let ch: any;
      let current: ChannelEditable;
      let merged: ChannelEditable;
      const preview = async () => {
        ({ ch, current } = await readChannelBranding());
        merged = { ...current, ...wanted };
        const changes = diff(current, merged);
        const warnings = channelProblems(wanted);
        if (!Object.keys(changes).length) warnings.push("These values are already set; applying changes nothing.");
        return { action: `Edit settings of channel "${ch.snippet?.title ?? ch.id}"`, before: current, after: changes, quotaUnits: COST.write + COST.list, warnings };
      };
      return confirmed("yt_update_channel", a, preview, async () => {
        const problems = channelProblems(wanted);
        if (problems.length) throw new Error(`Not applied: ${problems.join(" ")}`);
        const keys = Object.keys(diff(current, merged));
        const result = await applyChannelEdit(ch, merged);
        if (keys.length) recordUndo({ tool: "yt_update_channel", target: ch.id, label: `Channel settings of "${ch.snippet?.title ?? ch.id}"`, before: pick(current, keys), after: pick(result, keys) });
        return result;
      });
    },
  );

  defineTool(
    server,
    "yt_update_localizations",
    {
      title: "Translate a video's title and description",
      description:
        "Add, change or remove translated titles and descriptions on a video, so viewers who use another language see them. " +
        "The video needs a default language first (set it with yt_update_video). Languages you don't name stay as they are. " +
        "Two-step: preview, then confirmToken after the user's yes. 50 units (+1 to read).",
      inputSchema: {
        videoId,
        set: z
          .record(z.string().regex(/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/), z.object({ title: z.string().optional(), description: z.string().optional() }))
          .optional()
          .describe('By language code, e.g. {"hi": {"title": "...", "description": "..."}}'),
        remove: z.array(z.string()).optional().describe("Language codes whose translation to delete"),
        confirmToken,
      },
      annotations: WRITE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      if (!Object.keys(a.set ?? {}).length && !a.remove?.length) throw new Error("Nothing to change: pass set or remove.");
      let current: Awaited<ReturnType<typeof readLocalizations>>;
      let merged: ReturnType<typeof mergeLocalizations>;
      const problemsFor = () =>
        Object.entries(a.set ?? {}).flatMap(([lang, l]) => metadataProblems({ title: l.title, description: l.description }).map((p) => `${lang}: ${p}`));
      const preview = async () => {
        current = await readLocalizations(a.videoId);
        if (!current.defaultLanguage) throw new Error("This video has no default language. Set one with yt_update_video (defaultLanguage) first; YouTube requires it for translations.");
        merged = mergeLocalizations(current.localizations, a.set, a.remove);
        const changes = diff(current.localizations, merged);
        for (const lang of Object.keys(current.localizations)) if (!(lang in merged)) changes[lang] = { from: current.localizations[lang], to: null };
        const warnings = problemsFor();
        for (const lang of a.remove ?? []) if (!(lang in current.localizations)) warnings.push(`${lang}: there's no translation to remove.`);
        if (a.set?.[current.defaultLanguage]) warnings.push(`${current.defaultLanguage} is the video's own language; edit the main title and description with yt_update_video instead.`);
        if (!Object.keys(changes).length) warnings.push("These translations are already set; applying changes nothing.");
        return { action: `Update translations of "${current.title}" (default language ${current.defaultLanguage})`, before: current.localizations, after: changes, quotaUnits: COST.write + COST.list, warnings };
      };
      return confirmed("yt_update_localizations", a, preview, async () => {
        const problems = problemsFor();
        if (problems.length) throw new Error(`Not applied: ${problems.join(" ")}`);
        const result = await applyLocalizations(a.videoId, merged);
        recordUndo({ tool: "yt_update_localizations", target: a.videoId, label: `Translations of "${current.title}"`, before: current.localizations, after: result });
        return { localizations: result };
      });
    },
  );

  defineTool(
    server,
    "yt_update_caption",
    {
      title: "Edit a caption track",
      description:
        "Publish or unpublish a draft caption track, or replace its text with caption content you pass in (SRT, VTT, SBV or another format YouTube accepts). " +
        "Works in hosted mode too, since it takes the text, not a file. YouTube's API can't rename a track or change its language. " +
        "Two-step: preview, then confirmToken after the user's yes. 450 units (+50 to check the track).",
      inputSchema: {
        videoId,
        captionId: z.string().describe("From yt_list_captions"),
        isDraft: z.boolean().optional().describe("false publishes a draft, true hides the track from viewers"),
        content: z.string().max(1_000_000).optional().describe("New caption file content, replacing the track's text"),
        confirmToken,
      },
      annotations: WRITE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      if (a.isDraft === undefined && a.content === undefined) throw new Error("Nothing to change: pass isDraft or content.");
      if (a.content !== undefined && !a.content.trim()) throw new Error("content is empty.");
      let track: any;
      const preview = async () => {
        charge({ method: "captions.list", units: COST.captionsList });
        track = (await data().captions.list({ part: ["snippet"], videoId: a.videoId })).data.items?.find((c) => c.id === a.captionId);
        if (!track) throw new Error("That caption track isn't on this video.");
        const before = { language: track.snippet?.language, name: track.snippet?.name, isDraft: track.snippet?.isDraft ?? false, kind: track.snippet?.trackKind, lastUpdated: track.snippet?.lastUpdated };
        const after: Record<string, unknown> = {};
        if (a.isDraft !== undefined) after.isDraft = a.isDraft;
        if (a.content !== undefined) after.newText = `${Buffer.byteLength(a.content, "utf8")} bytes, ${a.content.split(/\r?\n/).length} lines (replaces the current text)`;
        const warnings: string[] = [];
        if (a.isDraft === false && before.isDraft) warnings.push("Viewers will see this track once it's published.");
        if (track.snippet?.trackKind === "asr") warnings.push("This is YouTube's automatic track; replacing it turns it into a regular track.");
        return { action: `Edit the ${before.language} caption track "${before.name ?? ""}"`, before, after, quotaUnits: COST.captionsUpdate + COST.captionsList, warnings };
      };
      return confirmed("yt_update_caption", a, preview, async () => {
        charge({ method: "captions.update", units: COST.captionsUpdate, write: true });
        const res = await data().captions.update({
          part: ["snippet"],
          requestBody: { id: a.captionId, snippet: { isDraft: a.isDraft ?? track.snippet?.isDraft ?? false } },
          ...(a.content !== undefined ? { media: { mimeType: "application/octet-stream", body: Readable.from([Buffer.from(a.content, "utf8")]) } } : {}),
        });
        return { captionId: res.data.id, isDraft: res.data.snippet?.isDraft, status: res.data.snippet?.status };
      });
    },
  );

  defineTool(
    server,
    "yt_undo_last",
    {
      title: "Undo the last edit",
      description:
        "Put back the previous values from the most recent edit made with yt_update_video, yt_update_localizations or yt_update_channel " +
        "(optionally the most recent on one video or channel). With list=true, shows the recent edits instead. Uploads, deletions, comments, playlists " +
        "and captions can't be undone this way. Two-step: preview, then confirmToken after the user's yes. 50 units (+1 to read).",
      inputSchema: {
        target: z.string().optional().describe("A video ID or channel ID, to undo the last edit on that one only"),
        list: z.boolean().default(false).describe("Show the recent edits that can be undone, changing nothing"),
        confirmToken,
      },
      annotations: WRITE,
    },
    async (a) => {
      if (a.list) {
        return { edits: listUndo(10).map((e) => ({ at: e.at, tool: e.tool, target: e.target, what: e.label, fields: Object.keys(e.before) })) };
      }
      requireScope(SCOPE.forceSsl, "--write");
      const entry: UndoEntry | undefined = latestUndo(a.target);
      if (!entry) throw new Error(a.target ? `No recorded edit on ${a.target} to undo.` : "No recorded edit to undo. Only edits made with this server are recorded.");
      let apply: () => Promise<unknown>;
      const preview = async () => {
        const warnings: string[] = [];
        let now: Record<string, unknown>;
        let after: Record<string, unknown>;
        if (entry.tool === "yt_update_video") {
          const current = editable(await readVideo(entry.target));
          const keys = Object.keys(entry.before);
          now = pick(current, keys);
          const wanted = unNull(entry.before) as Partial<Editable>;
          if (wanted.publishAt && current.privacyStatus !== "private") {
            delete wanted.publishAt;
            warnings.push("The video is no longer private, so its old schedule can't be restored.");
          }
          const merged = { ...current, ...wanted } as Editable;
          after = diff(now, pick(merged, keys));
          apply = () => applyVideoEdit(entry.target, wanted, merged);
        } else if (entry.tool === "yt_update_localizations") {
          const current = await readLocalizations(entry.target);
          now = current.localizations;
          const restore = mergeLocalizations(entry.before as any);
          after = diff(now, restore);
          for (const lang of Object.keys(now)) if (!(lang in restore)) after[lang] = { from: now[lang], to: null };
          apply = () => applyLocalizations(entry.target, restore);
        } else {
          const { ch, current } = await readChannelBranding();
          if (ch.id !== entry.target) throw new Error("That edit was on another channel than the one signed in now.");
          const keys = Object.keys(entry.before);
          now = pick(current, keys);
          const merged = { ...current, ...(unNull(entry.before) as ChannelEditable) };
          after = diff(now, pick(merged, keys));
          apply = () => applyChannelEdit(ch, merged);
        }
        if (JSON.stringify(now) !== JSON.stringify(pick(entry.after, Object.keys(now)))) {
          warnings.push("This changed again after that edit (maybe in Studio). Undoing puts back the values from before the edit, replacing the newer ones too.");
        }
        if (!Object.keys(after).length) warnings.push("The values are already back to what they were; applying changes nothing.");
        return { action: `Undo the edit from ${entry.at}: ${entry.label}`, before: now, after, quotaUnits: COST.write + COST.list, warnings };
      };
      return confirmed("yt_undo_last", { ...a, entry: entry.id }, preview, async () => {
        const result = await apply();
        removeUndo(entry.id);
        return { undone: entry.label, result };
      });
    },
  );

  defineTool(
    server,
    "yt_post_comment",
    {
      title: "Post a comment on a video",
      description:
        "Post a new top-level comment on a video, as the signed-in channel (to answer an existing comment, use yt_reply_comment). " +
        "The comment is public. Two-step: preview, then confirmToken after the user's yes. 50 units (+1 to read).",
      inputSchema: { videoId, text: z.string().min(1).max(10_000), confirmToken },
      annotations: WRITE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      let v: any;
      return confirmed(
        "yt_post_comment",
        a,
        async () => {
          charge({ method: "videos.list", units: COST.list });
          v = (await data().videos.list({ part: ["snippet", "status"], id: [a.videoId] })).data.items?.[0];
          if (!v) throw new Error(`No public or own video ${a.videoId}.`);
          const warnings = ["This is posted publicly under your channel's name."];
          if (v.status?.privacyStatus === "private") warnings.push("The video is private, so YouTube may refuse the comment.");
          return { action: `Comment on "${v.snippet?.title}"`, before: { video: v.snippet?.title, channel: v.snippet?.channelTitle }, after: { text: a.text }, quotaUnits: COST.write + COST.list, warnings };
        },
        async () => {
          charge({ method: "commentThreads.insert", units: COST.write, write: true });
          const res = await data().commentThreads.insert({
            part: ["snippet"],
            requestBody: { snippet: { channelId: v.snippet?.channelId, videoId: a.videoId, topLevelComment: { snippet: { textOriginal: a.text } } } },
          });
          return { commentId: res.data.snippet?.topLevelComment?.id, threadId: res.data.id };
        },
      );
    },
  );

  defineTool(
    server,
    "yt_manage_sections",
    {
      title: "Edit the channel home tab sections",
      description:
        "Create, change or delete a section (shelf) on the channel's home tab, such as a playlist shelf or popular uploads. " +
        "Sections are listed by yt_list_sections. Two-step: preview, then confirmToken after the user's yes. 50 units (+1 to read).",
      inputSchema: {
        action: z.enum(["create", "update", "delete"]),
        sectionId: z.string().optional().describe("For update and delete"),
        type: z
          .enum(["singlePlaylist", "multiplePlaylists", "popularUploads", "recentUploads", "allPlaylists", "multipleChannels", "subscriptions", "completedEvents", "liveEvents", "upcomingEvents"])
          .optional()
          .describe("Required to create"),
        title: z.string().max(100).optional().describe("Needed for multiplePlaylists and multipleChannels"),
        playlists: z.array(z.string()).optional().describe("Playlist IDs: one for singlePlaylist, several for multiplePlaylists"),
        channels: z.array(z.string()).optional().describe("Channel IDs for multipleChannels"),
        position: z.number().int().min(0).optional().describe("0 is the top"),
        confirmToken,
      },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      if (a.action !== "create" && !a.sectionId) throw new Error("Pass sectionId for update and delete (from yt_list_sections).");
      if (a.action === "create" && !a.type) throw new Error("Pass type to create a section.");
      let existing: any;
      const build = (base: any) => {
        const type = a.type ?? base?.snippet?.type;
        const snippet: any = { type, position: a.position ?? base?.snippet?.position };
        const title = a.title ?? base?.snippet?.title;
        if (title) snippet.title = title;
        const contentDetails: any = {};
        const playlists = a.playlists ?? base?.contentDetails?.playlists;
        const channels = a.channels ?? base?.contentDetails?.channels;
        if (playlists?.length) contentDetails.playlists = playlists;
        if (channels?.length) contentDetails.channels = channels;
        const problems: string[] = [];
        if (type === "singlePlaylist" && contentDetails.playlists?.length !== 1) problems.push("singlePlaylist needs exactly one playlist.");
        if (type === "multiplePlaylists" && !(contentDetails.playlists?.length > 1)) problems.push("multiplePlaylists needs two or more playlists.");
        if (type === "multipleChannels" && !contentDetails.channels?.length) problems.push("multipleChannels needs channels.");
        if ((type === "multiplePlaylists" || type === "multipleChannels") && !snippet.title) problems.push(`${type} needs a title.`);
        return { snippet, contentDetails, problems };
      };
      return confirmed(
        "yt_manage_sections",
        a,
        async () => {
          charge({ method: "channelSections.list", units: COST.list });
          const all = (await data().channelSections.list({ part: ["snippet", "contentDetails"], mine: true })).data.items ?? [];
          const shape = (x: any) => ({ id: x.id, type: x.snippet?.type, title: x.snippet?.title, position: x.snippet?.position, playlists: x.contentDetails?.playlists, channels: x.contentDetails?.channels });
          existing = a.sectionId ? all.find((x) => x.id === a.sectionId) : undefined;
          if (a.sectionId && !existing) throw new Error("That section isn't on the signed-in channel's home tab.");
          if (a.action === "delete") {
            return { action: `Delete the "${existing.snippet?.title ?? existing.snippet?.type}" section`, before: shape(existing), after: null, quotaUnits: COST.write + COST.list, warnings: ["The playlists and videos in it stay; only the shelf is removed."] };
          }
          const next = build(existing);
          return {
            action: a.action === "create" ? `Add a ${next.snippet.type} section to the home tab` : `Change the "${existing.snippet?.title ?? existing.snippet?.type}" section`,
            before: a.action === "create" ? { sections: all.map(shape) } : shape(existing),
            after: { ...next.snippet, ...next.contentDetails },
            quotaUnits: COST.write + COST.list,
            warnings: next.problems,
          };
        },
        async () => {
          if (a.action === "delete") {
            charge({ method: "channelSections.delete", units: COST.write, write: true });
            await data().channelSections.delete({ id: a.sectionId });
            return { deleted: a.sectionId };
          }
          const next = build(existing);
          if (next.problems.length) throw new Error(`Not applied: ${next.problems.join(" ")}`);
          const requestBody: any = { snippet: next.snippet, ...(Object.keys(next.contentDetails).length ? { contentDetails: next.contentDetails } : {}) };
          const part = ["snippet", ...(requestBody.contentDetails ? ["contentDetails"] : [])];
          charge({ method: `channelSections.${a.action === "create" ? "insert" : "update"}`, units: COST.write, write: true });
          const res =
            a.action === "create"
              ? await data().channelSections.insert({ part, requestBody })
              : await data().channelSections.update({ part, requestBody: { ...requestBody, id: a.sectionId } });
          return { sectionId: res.data.id, type: res.data.snippet?.type, position: res.data.snippet?.position };
        },
      );
    },
  );

  defineTool(
    server,
    "yt_watermark",
    {
      title: "Set or remove the channel watermark",
      description:
        "Set the branding watermark shown on all your videos (a local square PNG, JPG or GIF under 1 MB, 150x150 recommended; local mode only), " +
        "or remove it with action=unset. YouTube's API can't show the current watermark. Two-step: preview, then confirmToken after the user's yes. 50 units (+1 to read).",
      inputSchema: {
        action: z.enum(["set", "unset"]),
        imagePath: z.string().optional().describe("For set: local path to the image"),
        display: z.enum(["entireVideo", "endOfVideo", "customStart"]).default("entireVideo").describe("When the watermark shows"),
        startSeconds: z.number().int().min(0).optional().describe("For customStart: seconds from the start"),
        confirmToken,
      },
      annotations: WRITE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      let img: ReturnType<typeof localFile> | undefined;
      let fileHash = "";
      if (a.action === "set") {
        if (hosted()) throw new Error("Setting a watermark reads a local image, so it only works from Claude Code on your computer. Removing one works here.");
        if (!a.imagePath) throw new Error("Pass imagePath to set a watermark.");
        img = localFile(a.imagePath, [".png", ".jpg", ".jpeg", ".gif"], 1024 * 1024);
        fileHash = (await import("node:crypto")).createHash("sha256").update(fs.readFileSync(img.file)).digest("hex").slice(0, 16);
      }
      const timing =
        a.display === "endOfVideo"
          ? { type: "offsetFromEnd", offsetMs: "15000" }
          : a.display === "customStart"
            ? { type: "offsetFromStart", offsetMs: String((a.startSeconds ?? 0) * 1000) }
            : { type: "offsetFromStart", offsetMs: "0" };
      let channelId = "";
      return confirmed(
        "yt_watermark",
        { ...a, fileHash },
        async () => {
          charge({ method: "channels.list", units: COST.list });
          const ch = (await data().channels.list({ part: ["snippet"], mine: true })).data.items?.[0];
          if (!ch?.id) throw new Error("The signed-in account has no YouTube channel.");
          channelId = ch.id;
          return {
            action: a.action === "set" ? `Set the watermark on every video of "${ch.snippet?.title}"` : `Remove the watermark from "${ch.snippet?.title}"`,
            before: { channel: ch.snippet?.title },
            after: a.action === "set" ? { file: img!.name, bytes: img!.size, shows: a.display, ...(a.display === "customStart" ? { fromSecond: a.startSeconds ?? 0 } : {}) } : null,
            quotaUnits: COST.write + COST.list,
            warnings: ["This applies to all your videos at once. YouTube's API can't show the current watermark, so it can't be put back automatically."],
          };
        },
        async () => {
          charge({ method: `watermarks.${a.action}`, units: COST.write, write: true });
          if (a.action === "unset") {
            await data().watermarks.unset({ channelId });
            return { removed: true };
          }
          await data().watermarks.set({
            channelId,
            requestBody: { timing, position: { type: "corner", cornerPosition: "topRight" } },
            media: { mimeType: img!.mime === "application/octet-stream" ? "image/gif" : img!.mime, body: fs.createReadStream(img!.file) },
          });
          return { set: true, shows: a.display };
        },
      );
    },
  );

  // Reads a local file, which in hosted mode would be a file on the server: local (stdio) mode only.
  if (!hosted()) defineTool(
    server,
    "yt_set_banner",
    {
      title: "Change the channel banner",
      description:
        "Upload a local JPG or PNG (at least 2048x1152, 2560x1440 recommended, max 6 MB) as the channel banner. Two-step: preview, then confirmToken after the user's yes. " +
        "100 units (+1 to read).",
      inputSchema: { imagePath: z.string().describe("Local path to the image"), confirmToken },
      annotations: WRITE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      const img = localFile(a.imagePath, [".jpg", ".jpeg", ".png"], 6 * 1024 * 1024);
      const fileHash = (await import("node:crypto")).createHash("sha256").update(fs.readFileSync(img.file)).digest("hex").slice(0, 16);
      let ch: any;
      return confirmed(
        "yt_set_banner",
        { ...a, fileHash },
        async () => {
          ({ ch } = await readChannelBranding());
          return {
            action: `Replace the banner of "${ch.snippet?.title}"`,
            before: { banner: ch.brandingSettings?.image?.bannerExternalUrl ?? null },
            after: { file: img.name, bytes: img.size },
            quotaUnits: 2 * COST.write + COST.list,
            warnings: ["Images smaller than 2048x1152 are refused by YouTube. Keep logos and text in the middle 1546x423, the part shown on every device."],
          };
        },
        async () => {
          charge({ method: "channelBanners.insert", units: COST.write, write: true });
          const up = await data().channelBanners.insert({ media: { mimeType: img.mime, body: fs.createReadStream(img.file) } });
          if (!up.data.url) throw new Error("YouTube took the image but returned no banner URL.");
          charge({ method: "channels.update", units: COST.write, write: true });
          await data().channels.update({
            part: ["brandingSettings"],
            requestBody: { id: ch.id, brandingSettings: { ...(ch.brandingSettings ?? {}), image: { ...(ch.brandingSettings?.image ?? {}), bannerExternalUrl: up.data.url } } },
          });
          return { banner: up.data.url };
        },
      );
    },
  );

  defineTool(
    server,
    "yt_delete_video",
    {
      title: "Delete a video permanently",
      description:
        "Permanently delete one of your videos. This can't be undone: views, comments and the link are gone for good, and the same file can't be re-uploaded " +
        "to restore them. Consider yt_update_video with privacyStatus=private instead. Two-step: preview, then confirmToken only after the user " +
        "has read the preview and said yes to deleting this exact video. 50 units (+1 to read).",
      inputSchema: { videoId, confirmToken },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      requireScope(SCOPE.forceSsl, "--write");
      return confirmed(
        "yt_delete_video",
        a,
        async () => {
          charge({ method: "videos.list", units: COST.list });
          const v = (await data().videos.list({ part: ["snippet", "status", "statistics"], id: [a.videoId] })).data.items?.[0];
          if (!v) throw new Error(`No video ${a.videoId} on the signed-in channel.`);
          return {
            action: `PERMANENTLY DELETE "${v.snippet?.title}"`,
            before: {
              title: v.snippet?.title,
              published: v.snippet?.publishedAt,
              privacy: v.status?.privacyStatus,
              views: Number(v.statistics?.viewCount ?? 0),
              likes: Number(v.statistics?.likeCount ?? 0),
              comments: Number(v.statistics?.commentCount ?? 0),
            },
            after: null,
            quotaUnits: COST.write + COST.list,
            warnings: [
              "This can't be undone. The views, likes, comments and link are lost for good.",
              "Making the video private keeps everything and hides it just as well.",
            ],
          };
        },
        async () => {
          charge({ method: "videos.delete", units: COST.write, write: true });
          await data().videos.delete({ id: a.videoId });
          return { deleted: a.videoId };
        },
      );
    },
  );
}
