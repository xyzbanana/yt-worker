import { Innertube } from 'youtubei.js/cf-worker';

export interface Env {
  /** Optional: wrangler secret put API_KEY  -> clients must send header x-api-key */
  API_KEY?: string;
}

// ---- cache TTLs (seconds) ----
const TTL = { channel: 6 * 3600, playlists: 3600, playlist: 1800, video: 900, captions: 3600 };
const MAX_PAGES = 10; // safety cap on continuation requests per call (Worker subrequest limit)

// NOTE: do NOT cache the Innertube instance/promise in a global. Workers forbid
// sharing I/O promises across requests ("promise created by a request that has since ended").
function getYT(needPlayer: boolean): Promise<Innertube> {
  return Innertube.create({
    generate_session_locally: true,
    retrieve_player: needPlayer, // player (base.js) is only needed to decipher format URLs
    lang: 'en',
    location: 'US',
  });
}

// ---- helpers ----
const txt = (v: any): string => (v == null ? '' : typeof v === 'string' ? v : v.text ?? v.toString?.() ?? '');
const num = (v: any): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function json(data: unknown, status = 200, ttl = 0): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      ...(ttl ? { 'cache-control': `public, max-age=${ttl}` } : { 'cache-control': 'no-store' }),
    },
  });
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function resolveChannelId(yt: Innertube, params: URLSearchParams): Promise<string> {
  const id = params.get('id');
  if (id) {
    if (!/^UC[\w-]{22}$/.test(id)) throw new HttpError(400, 'id must be a channel ID (UC...)');
    return id;
  }
  const handle = params.get('handle');
  if (handle) {
    const h = handle.startsWith('@') ? handle : `@${handle}`;
    const ep: any = await yt.resolveURL(`https://www.youtube.com/${h}`);
    const browseId = ep?.payload?.browseId;
    if (!browseId) throw new HttpError(404, 'Handle not found');
    return browseId;
  }
  throw new HttpError(400, 'Provide ?id=UC... or ?handle=@name');
}

// ---- handlers ----
async function channelInfo(yt: Innertube, params: URLSearchParams) {
  const channelId = await resolveChannelId(yt, params);
  const ch: any = await yt.getChannel(channelId);
  const m = ch.metadata ?? {};
  return {
    id: m.external_id ?? channelId,
    title: m.title ?? null,
    description: m.description ?? null,
    url: m.url ?? `https://www.youtube.com/channel/${channelId}`,
    vanity_url: m.vanity_channel_url ?? null,
    avatar: m.avatar?.[0]?.url ?? null,
    keywords: m.keywords ?? null,
    // header layout differs between channels; best-effort
    subscribers: txt(ch.header?.subscribers ?? ch.header?.content?.metadata) || null,
  };
}

async function channelPlaylists(yt: Innertube, params: URLSearchParams) {
  const channelId = await resolveChannelId(yt, params);
  const limit = Math.min(num(params.get('limit')) ?? 200, 1000);
  const ch: any = await yt.getChannel(channelId);
  let feed: any = await ch.getPlaylists();

  const out: any[] = [];
  let pages = 0;
  while (feed) {
    for (const p of feed.playlists ?? []) {
      // Old layout = GridPlaylist, new layout = LockupView; handle both.
      const id = p.id ?? p.content_id;
      if (!id) continue;
      out.push({
        id,
        title: txt(info.title) || txt(p.metadata?.title),
        video_count: txt(info.video_count) || txt(p.video_count_short) || null,
        thumbnail: info.thumbnails?.[0]?.url ?? null,
        url: `https://www.youtube.com/playlist?list=${id}`,
      });
    }
    if (out.length >= limit || !feed.has_continuation || ++pages >= MAX_PAGES) break;
    feed = await feed.getContinuation();
  }
  return { channel_id: channelId, count: Math.min(out.length, limit), playlists: out.slice(0, limit) };
}

// Thumbnails arrive as several sizes; take the one closest to a target width.
function pickThumbnail(thumbnails, target = 480) {
    if (!Array.isArray(thumbnails)) return '';
    const usable = thumbnails.filter((t) => t && t.url);
    if (usable.length === 0) return '';
    return usable.reduce((best, t) =>
        Math.abs((t.width ?? 0) - target) < Math.abs((best.width ?? 0) - target) ? t : best
    ).url;
}

async function playlistInfo(yt: Innertube, params: URLSearchParams) {
  const id = params.get('id');
  if (!id) throw new HttpError(400, 'Provide ?id=PL...');
  const limit = Math.min(num(params.get('limit')) ?? 500, 5000);

  let pl: any = await yt.getPlaylist(id);
  const info = pl.info ?? {};
  const videos: any[] = [];
  let pages = 0;
  while (pl) {
    for (const v of pl.items ?? []) {
      if (!v?.id) continue; // skip unavailable / non-video items
      videos.push({
        id: v.id,
        title: txt(v.title),
        index: txt(v.index) || null,
        duration_seconds: v.duration?.seconds ?? null,
        author: txt(v.author?.name ?? v.author),
        thumbnail: v.thumbnails?.[0]?.url ?? null,
        url: `https://www.youtube.com/watch?v=${v.id}`,
      });
    }
    if (videos.length >= limit || !pl.has_continuation || ++pages >= MAX_PAGES) break;
    pl = await pl.getContinuation();
  }
  return {
    id,
    title: info.title ?? null,
    author: info.author?.name ?? null,
    description: info.description ?? null,
    total_items: info.total_items ?? null,
    last_updated: info.last_updated ?? null,
    playlistThumbnail: pickThumbnail(info.thumbnails, 480),
    count: Math.min(videos.length, limit),
    videos: videos.slice(0, limit),
  };
}

function pickPublishDate(info: any): string | null {
  // Location varies by version; try the known spots.
  const mf = info.page?.[0]?.microformat ?? info.page?.[1]?.microformat;
  return mf?.publish_date ?? mf?.upload_date ?? info.basic_info?.start_timestamp?.toISOString?.() ?? null;
}

async function formatEntry(yt: Innertube, f: any) {
  let url: string | null = f.url ?? null;
  if (!url) {
    try {
      url = await f.decipher(yt.session.player); // signatureCipher -> real URL
    } catch {
      url = null;
    }
  }
  return {
    itag: f.itag,
    mime_type: f.mime_type,
    quality: f.quality_label ?? f.audio_quality ?? f.quality ?? null,
    width: f.width ?? null,
    height: f.height ?? null,
    fps: f.fps ?? null,
    bitrate: f.bitrate ?? null,
    content_length: num(f.content_length),
    has_video: !!f.has_video,
    has_audio: !!f.has_audio,
    url, // signed, expires in a few hours, may be IP-bound
  };
}

const CLIENTS = ['WEB', 'TV', 'WEB_EMBEDDED', 'MWEB', 'ANDROID', 'IOS'] as const;

/** Try several InnerTube clients; return the first one YouTube lets us play. */
async function loadVideo(yt: Innertube, id: string) {
  const tried: string[] = [];
  let first: any = null;
  for (const client of CLIENTS) {
    try {
      const info: any = await yt.getBasicInfo(id, { client } as any);
      first ??= info;
      const st = info.playability_status?.status;
      if (!st || st === 'OK') return { info, client: client as string, playable: true, tried };
      tried.push(`${client}:${st}`);
    } catch (e: any) {
      tried.push(`${client}:error(${String(e?.message ?? e).slice(0, 80)})`);
    }
  }
  return { info: first, client: null as string | null, playable: false, tried };
}

async function videoInfo(yt: Innertube, params: URLSearchParams) {
  const id = params.get('id');
  if (!id || !/^[\w-]{11}$/.test(id)) throw new HttpError(400, 'Provide ?id=<11-char video ID>');
  const withFormats = params.get('formats') !== '0';

  const loaded = await loadVideo(yt, id);
  let info: any = loaded.info;
  let fallback: any = null;
  if (!loaded.playable) {
    // Player endpoint is blocked (bot-check). Metadata usually still comes from the "next" endpoint.
    try {
      const full: any = await yt.getInfo(id);
      const pi = full.primary_info ?? {};
      const si = full.secondary_info ?? {};
      fallback = {
        title: txt(pi.title) || null,
        description: txt(si.description) || null,
        view_count: txt(pi.view_count?.original_view_count ?? pi.view_count?.view_count) || null,
        published_text: txt(pi.published) || null,
        channel: { name: txt(si.owner?.author?.name ?? si.owner?.author) || null, id: si.owner?.author?.id ?? null },
      };
      info = info ?? full;
    } catch {
      /* keep fallback null */
    }
    if (!info && !fallback) {
      throw new HttpError(502, `Blocked by YouTube (attempts: ${loaded.tried.join(', ')})`);
    }
  }
  info = info ?? {};
  const b = info.basic_info ?? {};

  const result: any = {
    playable: loaded.playable,
    client: loaded.client,
    ...(loaded.playable
      ? {}
      : {
          blocked_reason: 'YouTube bot-check on this IP; formats and captions unavailable',
          attempts: loaded.tried,
          fallback,
        }),
    id: b.id ?? id,
    title: b.title ?? null,
    description: b.short_description ?? null,
    duration_seconds: b.duration ?? null,
    published_at: pickPublishDate(info),
    view_count: b.view_count ?? null,
    like_count: b.like_count ?? null,
    channel: { id: b.channel_id ?? null, name: b.author ?? null },
    is_live: !!b.is_live,
    thumbnail: b.thumbnail?.[0]?.url ?? null,
    captions: (info.captions?.caption_tracks ?? [])
      .filter((t: any) => ['en', 'vi'].includes(String(t.language_code).split('-')[0]))
      .map((t: any) => ({
        lang: t.language_code,
        name: txt(t.name),
        auto_generated: t.kind === 'asr',
        base_url: t.base_url,
      })),
  };

  if (withFormats && loaded.playable) {
    const sd = info.streaming_data ?? {};
    const [progressive, adaptive] = await Promise.all([
      Promise.all((sd.formats ?? []).map((f: any) => formatEntry(yt, f))),
      Promise.all((sd.adaptive_formats ?? []).map((f: any) => formatEntry(yt, f))),
    ]);
    result.formats = {
      progressive, // video+audio in one file (usually <= 360p/720p)
      adaptive, // separate video-only / audio-only (up to 4K+); must be merged client-side
    };
  }
  return result;
}

async function captionsHandler(yt: Innertube, params: URLSearchParams): Promise<Response> {
  const id = params.get('id');
  const lang = params.get('lang') ?? 'en';
  if (!id || !/^[\w-]{11}$/.test(id)) throw new HttpError(400, 'Provide ?id=<video ID>&lang=en|vi');
  if (!['en', 'vi'].includes(lang)) throw new HttpError(400, 'lang must be en or vi');

  const info: any = await yt.getBasicInfo(id);
  const tracks: any[] = info.captions?.caption_tracks ?? [];
  // Prefer manual track over auto-generated (asr) for the same language.
  const matches = tracks.filter((t) => String(t.language_code).split('-')[0] === lang);
  const track = matches.find((t) => t.kind !== 'asr') ?? matches[0];
  if (!track) throw new HttpError(404, `No ${lang} caption track`);

  const url = new URL(track.base_url);
  url.searchParams.set('fmt', 'vtt');
  const res = await fetch(url.toString());
  const body = await res.text();
  if (!res.ok || !body.trim()) {
    // Typical cause: PoToken required / datacenter IP blocked.
    throw new HttpError(502, `Caption fetch failed (HTTP ${res.status}, empty=${!body.trim()}). Likely PoToken/IP block.`);
  }
  return new Response(body, {
    headers: {
      'content-type': 'text/vtt; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': `public, max-age=${TTL.captions}`,
    },
  });
}

// ---- router ----
const routes: Record<string, { fn: (yt: Innertube, p: URLSearchParams) => Promise<any>; ttl: number }> = {
  '/channel': { fn: channelInfo, ttl: TTL.channel },
  '/channel/playlists': { fn: channelPlaylists, ttl: TTL.playlists },
  '/playlist': { fn: playlistInfo, ttl: TTL.playlist },
  '/video': { fn: videoInfo, ttl: TTL.video },
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': 'x-api-key',
          'access-control-allow-methods': 'GET, OPTIONS',
        },
      });
    }
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);

    if (env.API_KEY && request.headers.get('x-api-key') !== env.API_KEY) {
      return json({ error: 'Unauthorized' }, 401);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (path === '/') {
      return json({
        endpoints: [
          'GET /channel?id=UC...|handle=@name',
          'GET /channel/playlists?id=UC...|handle=@name&limit=200',
          'GET /playlist?id=PL...&limit=500',
          'GET /video?id=VIDEO_ID&formats=0|1',
          'GET /captions?id=VIDEO_ID&lang=en|vi',
        ],
      });
    }

    // Edge cache (keyed by full URL, ignoring the api key header)
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: 'GET' });
    const cached = await cache.match(cacheKey);
    if (cached) return cached;

    try {
      const needPlayer = path === '/video' && url.searchParams.get('formats') !== '0';
      const yt = await getYT(needPlayer);
      let response: Response;
      let ttl = 0;

      if (path === '/captions') {
        response = await captionsHandler(yt, url.searchParams);
        ttl = TTL.captions;
      } else if (routes[path]) {
        const route = routes[path];
        // Video URLs (formats) expire; keep their cache short.
        ttl = route.ttl;
        response = json(await route.fn(yt, url.searchParams), 200, ttl);
      } else {
        return json({ error: 'Not found' }, 404);
      }

      if (ttl) ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    } catch (e: any) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      return json({ error: 'Upstream error', detail: String(e?.message ?? e) }, 502);
    }
  },
};
