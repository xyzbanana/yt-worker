import { Innertube } from 'youtubei.js/cf-worker';

export interface Env {
  /** wrangler secret put API_KEY  -> required for /stream, optional for other routes */
  API_KEY?: string;
}

const TTL = { channel: 6 * 3600, playlists: 3600, playlist: 1800, video: 900, blocked: 60, captions: 3600 };
const MAX_PAGES = 10; // cap on continuation requests per call (Worker subrequest limit)
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const CLIENTS = ['WEB', 'TV', 'WEB_EMBEDDED', 'MWEB', 'ANDROID', 'IOS'] as const;

// A new Innertube per request: Workers forbid sharing unsettled promises across requests.
function getYT(needPlayer: boolean): Promise<Innertube> {
  return Innertube.create({
    generate_session_locally: true,
    retrieve_player: needPlayer, // player (base.js) only needed to decipher format URLs
    lang: 'en',
    location: 'US',
  });
}

// ---------- helpers ----------
const txt = (v: any): string => (v == null ? '' : typeof v === 'string' ? v : v.text ?? v.toString?.() ?? '');
const num = (v: any): number | null => {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) ? n : null;
};

function json(data: unknown, status = 200, ttl = 0): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': ttl ? `public, max-age=${ttl}` : 'no-store',
    },
  });
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const isVideoId = (id: string | null): id is string => !!id && /^[\w-]{11}$/.test(id);

// ---------- channel ----------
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
      const id = p.id ?? p.content_id; // GridPlaylist or LockupView
      if (!id) continue;
      out.push({
        id,
        title: txt(p.title) || txt(p.metadata?.title),
        video_count: txt(p.video_count) || txt(p.video_count_short) || null,
        thumbnail: p.thumbnails?.[0]?.url ?? null,
        url: `https://www.youtube.com/playlist?list=${id}`,
      });
    }
    if (out.length >= limit || !feed.has_continuation || ++pages >= MAX_PAGES) break;
    feed = await feed.getContinuation();
  }
  return { channel_id: channelId, count: Math.min(out.length, limit), playlists: out.slice(0, limit) };
}

// ---------- playlist ----------
/** Entries are PlaylistVideo (id) or LockupView (content_id + content_type). */
function normalizeWatchId(item: any): string | null {
  if (!item) return null;
  const playable = item.content_type === undefined || item.content_type === 'VIDEO' || item.content_type === 'SHORT';
  return item.id ?? (playable ? item.content_id : null) ?? null;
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
      const watchId = normalizeWatchId(v);
      if (!watchId) continue;
      videos.push({
        id: watchId,
        title: txt(v.title) || txt(v.metadata?.title),
        index: txt(v.index) || null,
        duration_seconds: v.duration?.seconds ?? null,
        author: txt(v.author?.name ?? v.author),
        thumbnail: v.thumbnails?.[0]?.url ?? null,
        url: `https://www.youtube.com/watch?v=${watchId}`,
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
    count: Math.min(videos.length, limit),
    videos: videos.slice(0, limit),
  };
}

// ---------- video: source 1 = youtubei.js clients ----------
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

async function formatEntry(yt: Innertube, f: any) {
  let url: string | null = f.url ?? null;
  if (!url) {
    try {
      url = await f.decipher(yt.session.player);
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
    url, // signed, expires in hours, usually IP-bound
  };
}

function metaFromInfo(info: any, id: string) {
  const b = info?.basic_info ?? {};
  const mf = info?.page?.[0]?.microformat ?? info?.page?.[1]?.microformat;
  return {
    id: b.id ?? id,
    title: b.title ?? null,
    description: b.short_description ?? null,
    duration_seconds: b.duration ?? null,
    published_at: mf?.publish_date ?? mf?.upload_date ?? null,
    view_count: b.view_count ?? null,
    like_count: b.like_count ?? null,
    channel: { id: b.channel_id ?? null, name: b.author ?? null },
    is_live: !!b.is_live,
    thumbnail: b.thumbnail?.[0]?.url ?? null,
  };
}

// ---------- video: source 2 = watch page (HTML) ----------
/** String-aware brace matcher: pull `ytInitialPlayerResponse = {...}` out of the page. */
function extractJsonVar(html: string, marker: string): any | null {
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const start = html.indexOf('{', idx);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function watchPage(id: string): Promise<{ pr: any; data: any } | null> {
  const res = await fetch(`https://www.youtube.com/watch?v=${id}&hl=en&gl=US&has_verified=1&bpctr=9999999999`, {
    headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9', Cookie: 'CONSENT=YES+1; SOCS=CAI' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const html = await res.text();
  return {
    pr: extractJsonVar(html, 'ytInitialPlayerResponse = '),
    data: extractJsonVar(html, 'ytInitialData = '),
  };
}

function metaFromPage(id: string, pr: any, data: any) {
  const vd = pr?.videoDetails ?? {};
  const mf = pr?.microformat?.playerMicroformatRenderer ?? {};
  const primary = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents?.find(
    (c: any) => c?.videoPrimaryInfoRenderer,
  )?.videoPrimaryInfoRenderer;
  const runs = (primary?.title?.runs ?? []).map((r: any) => r.text).join('');
  return {
    id,
    title: vd.title ?? (runs || null),
    description: vd.shortDescription ?? null,
    duration_seconds: num(vd.lengthSeconds),
    published_at: mf.publishDate ?? mf.uploadDate ?? null,
    published_text: primary?.dateText?.simpleText ?? null,
    view_count: num(vd.viewCount) ?? primary?.viewCount?.videoViewCountRenderer?.viewCount?.simpleText ?? null,
    like_count: null,
    channel: { id: vd.channelId ?? null, name: vd.author ?? null },
    is_live: !!vd.isLiveContent,
    thumbnail: vd.thumbnail?.thumbnails?.slice(-1)?.[0]?.url ?? null,
  };
}

async function rawFormatEntry(yt: Innertube, f: any) {
  const mime = String(f.mimeType ?? '');
  const player: any = (yt.session as any).player;
  let url: string | null = f.url ?? null;
  let resolved = !!url && !f.signatureCipher && !f.cipher;
  if (player) {
    try {
      // handles signatureCipher and the throttling "n" parameter
      url = player.decipher(f.url, f.signatureCipher, f.cipher) ?? url;
      resolved = !!url;
    } catch {
      if (!f.url) url = null;
    }
  }
  return {
    itag: f.itag,
    mime_type: mime,
    quality: f.qualityLabel ?? f.audioQuality ?? f.quality ?? null,
    width: f.width ?? null,
    height: f.height ?? null,
    fps: f.fps ?? null,
    bitrate: f.bitrate ?? null,
    content_length: num(f.contentLength),
    has_video: mime.startsWith('video/'),
    has_audio: !!f.audioQuality || mime.startsWith('audio/'),
    url,
    ...(resolved ? {} : { needs_decipher: true }), // url missing or may be throttled
  };
}

// ---------- captions tracks (both sources) ----------
function wantedTracks(tracks: any[]) {
  return tracks
    .map((t) => ({
      lang: t.language_code ?? t.languageCode,
      name: txt(t.name) || t.name?.simpleText || '',
      auto_generated: t.kind === 'asr',
      base_url: t.base_url ?? t.baseUrl,
    }))
    .filter((t) => ['en', 'vi'].includes(String(t.lang).split('-')[0]));
}

// ---------- video: public handler ----------
async function oembed(id: string) {
  // Unauthenticated; not bot-checked like the player endpoint.
  try {
    const target = encodeURIComponent(`https://www.youtube.com/watch?v=${id}`);
    const res = await fetch(`https://www.youtube.com/oembed?url=${target}&format=json`, {
      headers: { accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const d: any = await res.json();
    return {
      title: String(d.title ?? '').trim() || null,
      author_name: String(d.author_name ?? '').trim() || null,
      author_url: String(d.author_url ?? '').trim() || null,
      thumbnail: String(d.thumbnail_url ?? '').trim() || null,
    };
  } catch {
    return null;
  }
}

/** Merge metadata objects: first non-empty value wins, in the given order. */
function mergeMeta(...parts: any[]) {
  const out: any = {};
  for (const p of parts) {
    if (!p) continue;
    for (const [k, v] of Object.entries(p)) {
      if (k === 'channel') {
        out.channel = { ...(v as object), ...Object.fromEntries(Object.entries(out.channel ?? {}).filter(([, x]) => x != null)) };
      } else if (out[k] == null || out[k] === '') {
        out[k] = v;
      }
    }
  }
  return out;
}

async function videoInfo(yt: Innertube, params: URLSearchParams) {
  const id = params.get('id');
  if (!isVideoId(id)) throw new HttpError(400, 'Provide ?id=<11-char video ID>');
  const withFormats = params.get('formats') !== '0';

  // 1) youtubei.js, several clients
  const loaded = await loadVideo(yt, id);
  if (loaded.playable) {
    const out: any = {
      playable: true,
      source: `youtubei:${loaded.client}`,
      ...metaFromInfo(loaded.info, id),
      captions: wantedTracks(loaded.info.captions?.caption_tracks ?? []),
    };
    if (withFormats) {
      const sd = loaded.info.streaming_data ?? {};
      const [progressive, adaptive] = await Promise.all([
        Promise.all((sd.formats ?? []).map((f: any) => formatEntry(yt, f))),
        Promise.all((sd.adaptive_formats ?? []).map((f: any) => formatEntry(yt, f))),
      ]);
      out.formats = { progressive, adaptive };
    }
    return out;
  }

  // 2) watch page HTML
  const attempts = [...loaded.tried];
  let page: { pr: any; data: any } | null = null;
  try {
    page = await watchPage(id);
  } catch (e: any) {
    attempts.push(`watch-page:error(${String(e?.message ?? e).slice(0, 80)})`);
  }
  const pr = page?.pr;
  const pageMeta = page ? metaFromPage(id, pr, page.data) : null;
  const status = pr?.playabilityStatus?.status;

  if (pr && status === 'OK' && pr.streamingData) {
    const out: any = {
      playable: true,
      source: 'watch-page',
      ...pageMeta,
      captions: wantedTracks(pr.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []),
    };
    if (withFormats) {
      const sd = pr.streamingData;
      const [progressive, adaptive] = await Promise.all([
        Promise.all((sd.formats ?? []).map((f: any) => rawFormatEntry(yt, f))),
        Promise.all((sd.adaptiveFormats ?? []).map((f: any) => rawFormatEntry(yt, f))),
      ]);
      out.formats = { progressive, adaptive };
    }
    return out;
  }
  attempts.push(`watch-page:${status ?? 'no-data'}`);

  // 3) blocked: best-effort metadata (next endpoint + page + oEmbed)
  let nextMeta: any = null;
  try {
    const full: any = await yt.getInfo(id);
    const pi = full.primary_info ?? {};
    const si = full.secondary_info ?? {};
    nextMeta = {
      title: txt(pi.title) || null,
      description: txt(si.description) || null,
      view_count: txt(pi.view_count?.original_view_count ?? pi.view_count?.view_count) || null,
      published_text: txt(pi.published) || null,
      channel: { name: txt(si.owner?.author?.name ?? si.owner?.author) || null, id: si.owner?.author?.id ?? null },
    };
  } catch {
    /* ignore */
  }
  const oe = await oembed(id);
  const oeMeta = oe && { title: oe.title, thumbnail: oe.thumbnail, channel: { name: oe.author_name, url: oe.author_url } };
  const merged = mergeMeta(loaded.info ? metaFromInfo(loaded.info, id) : null, pageMeta, nextMeta, oeMeta);

  if (!merged.title) throw new HttpError(502, `Blocked by YouTube (attempts: ${attempts.join(', ')})`);
  return {
    playable: false,
    blocked_reason: 'YouTube bot-check on this IP; formats unavailable',
    attempts,
    id,
    ...merged,
    captions: wantedTracks(pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []),
  };
}

// ---------- captions ----------
async function captionsHandler(yt: Innertube, params: URLSearchParams): Promise<Response> {
  const id = params.get('id');
  const lang = params.get('lang') ?? 'en';
  if (!isVideoId(id)) throw new HttpError(400, 'Provide ?id=<video ID>&lang=en|vi');
  if (!['en', 'vi'].includes(lang)) throw new HttpError(400, 'lang must be en or vi');

  let tracks: any[] = [];
  try {
    const info: any = await yt.getBasicInfo(id);
    tracks = wantedTracks(info.captions?.caption_tracks ?? []);
  } catch {
    /* fall through to watch page */
  }
  if (tracks.length === 0) {
    const page = await watchPage(id).catch(() => null);
    tracks = wantedTracks(page?.pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []);
  }
  const matches = tracks.filter((t) => String(t.lang).split('-')[0] === lang);
  const track = matches.find((t) => !t.auto_generated) ?? matches[0];
  if (!track?.base_url) throw new HttpError(404, `No ${lang} caption track available (or blocked)`);

  const url = new URL(track.base_url);
  url.searchParams.set('fmt', 'vtt');
  const res = await fetch(url.toString(), { headers: { 'User-Agent': BROWSER_UA } });
  const body = await res.text();
  if (!res.ok || !body.trim()) {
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

// ---------- stream through the Worker (same IP gets the link and downloads it) ----------
async function streamHandler(request: Request, yt: Innertube, params: URLSearchParams): Promise<Response> {
  const id = params.get('id');
  const itag = params.get('itag');
  if (!isVideoId(id) || !itag) throw new HttpError(400, 'Provide ?id=<video ID>&itag=<format itag>');

  const info: any = await videoInfo(yt, new URLSearchParams({ id, formats: '1' }));
  if (!info.playable) throw new HttpError(502, 'Video is not playable from this IP');
  const all = [...(info.formats?.progressive ?? []), ...(info.formats?.adaptive ?? [])];
  const f = all.find((x: any) => String(x.itag) === itag);
  if (!f?.url) throw new HttpError(404, 'Format not found or URL could not be resolved');

  const headers: Record<string, string> = { 'User-Agent': BROWSER_UA };
  const range = request.headers.get('range');
  if (range) headers.Range = range;
  const upstream = await fetch(f.url, { headers });
  if (!upstream.ok && upstream.status !== 206) throw new HttpError(502, `Upstream returned ${upstream.status}`);

  const out = new Headers();
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set('access-control-allow-origin', '*');
  out.set('cache-control', 'no-store');
  if (params.get('download') === '1') out.set('content-disposition', `attachment; filename="${id}-${itag}"`);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

// ---------- router ----------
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
          'access-control-allow-headers': 'x-api-key, range',
          'access-control-allow-methods': 'GET, OPTIONS',
        },
      });
    }
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // Auth: header x-api-key, or ?key= (needed for <video src>) on /stream only.
    /*const provided = request.headers.get('x-api-key') ?? (path === '/stream' ? url.searchParams.get('key') : null);
    if (path === '/stream' && !env.API_KEY) {
      return json({ error: '/stream is disabled until API_KEY secret is set (it would be an open proxy)' }, 403);
    }*/
    if (env.API_KEY && provided !== env.API_KEY) return json({ error: 'Unauthorized' }, 401);

    if (path === '/') {
      return json({
        endpoints: [
          'GET /channel?id=UC...|handle=@name',
          'GET /channel/playlists?id=UC...|handle=@name&limit=200',
          'GET /playlist?id=PL...&limit=500',
          'GET /video?id=VIDEO_ID&formats=0|1',
          'GET /captions?id=VIDEO_ID&lang=en|vi',
          'GET /stream?id=VIDEO_ID&itag=NNN[&download=1]  (API_KEY required; supports Range)',
        ],
      });
    }

    try {
      if (path === '/stream') {
        return await streamHandler(request, await getYT(true), url.searchParams);
      }

      // Edge cache (keyed by URL only)
      const cache = caches.default;
      const cacheKey = new Request(url.toString(), { method: 'GET' });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      let response: Response;
      let ttl = 0;
      if (path === '/captions') {
        response = await captionsHandler(await getYT(false), url.searchParams);
        ttl = TTL.captions;
      } else if (routes[path]) {
        const needPlayer = path === '/video' && url.searchParams.get('formats') !== '0';
        const data = await routes[path].fn(await getYT(needPlayer), url.searchParams);
        ttl = path === '/video' && data?.playable === false ? TTL.blocked : routes[path].ttl;
        response = json(data, 200, ttl);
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
