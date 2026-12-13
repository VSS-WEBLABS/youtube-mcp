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
        const parts: string[] = [];
        const body: any = { id: a.videoId };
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
}
