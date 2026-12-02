/**
 * QuickMedia Downloader - Multi-Platform Media Interceptor
 * Runs in the MAIN world context on TikTok, Instagram, Threads, and YouTube
 * Extracts direct no-watermark MP4s (TikTok), original CDN MP4s/images (Instagram & Threads),
 * and streaming metadata (YouTube).
 */

(function () {
  'use strict';

  if (window.__QM_SOCIAL_INTERCEPTOR_INSTALLED__) return;
  window.__QM_SOCIAL_INTERCEPTOR_INSTALLED__ = true;

  const host = window.location.hostname;
  const isTikTok = host.includes('tiktok.com');
  const isInstagram = host.includes('instagram.com');
  const isThreads = host.includes('threads.net') || host.includes('threads.com');
  const isMeta = isInstagram || isThreads;
  const isYouTube = host.includes('youtube.com');

  const mediaCache = new Map(); // id / shortcode / posterKey -> { platform, id, variants, images, poster, title, noWatermark }

  function formatResLabel(w, h, bitrate) {
    const maxDim = Math.max(Number(w) || 0, Number(h) || 0);
    const minDim = Math.min(Number(w) || 0, Number(h) || 0);
    if (maxDim >= 3840 || minDim >= 2160) return '4K';
    if (maxDim >= 2560 || minDim >= 1440) return '2K';
    if (maxDim >= 1920 || minDim >= 1080) return '1080p';
    if (maxDim >= 1280 || minDim >= 720) return '720p';
    if (maxDim >= 854 || minDim >= 480) return '480p';
    if (minDim >= 360) return '360p';
    if (bitrate) {
      if (bitrate >= 2500000) return '1080p';
      if (bitrate >= 1000000) return '720p';
      if (bitrate >= 400000) return '480p';
    }
    return 'HD';
  }

  function getUrlKey(url) {
    if (!url || typeof url !== 'string') return null;
    try {
      const u = new URL(url);
      const parts = u.pathname.split('/').filter(Boolean);
      return parts.length ? parts[parts.length - 1] : null;
    } catch {
      return null;
    }
  }

  function storeMediaRecord(keys, record) {
    if (!record) return;
    for (const rawKey of keys) {
      if (!rawKey) continue;
      const k = String(rawKey);
      const existing = mediaCache.get(k);
      if (!existing || ((record.variants?.length || 0) >= (existing.variants?.length || 0))) {
        mediaCache.set(k, record);
      }
    }
    if (record.poster) {
      const posterFile = getUrlKey(record.poster);
      if (posterFile && posterFile.length > 8) {
        mediaCache.set(`poster:${posterFile}`, record);
      }
    }
  }

  function broadcastMedia(record) {
    if (!record) return;
    window.postMessage({
      type: 'QM_SOCIAL_MEDIA_DATA',
      data: record
    }, '*');
  }

  // =========================================================================
  // 1. TIKTOK (No-Watermark Video & Slideshow Photo Extractor)
  // =========================================================================
  function extractTikTokItem(item) {
    if (!item || typeof item !== 'object') return null;
    const id = item.id || item.aweme_id || item.itemId;
    const videoObj = item.video;
    const imagePost = item.imagePost || item.image_post_info;

    if (!id && !videoObj && !imagePost) return null;

    const variants = [];
    const seenUrls = new Set();

    const addVariant = (url, w, h, bitrate, codec = '') => {
      if (!url || typeof url !== 'string' || !url.startsWith('http') || seenUrls.has(url)) return;
      seenUrls.add(url);
      const label = formatResLabel(w, h, bitrate);
      const codecScore = (codec && codec.toLowerCase().includes('h264')) || !codec ? 1 : 0;
      variants.push({
        url,
        width: Number(w) || 0,
        height: Number(h) || 0,
        bitrate: Number(bitrate) || 0,
        codecScore,
        label
      });
    };

    if (videoObj) {
      // NOTE: Strictly use playAddr / bitrateInfo (no watermark). NEVER use downloadAddr (watermarked).
      if (Array.isArray(videoObj.bitrateInfo)) {
        for (const br of videoObj.bitrateInfo) {
          const playStruct = br.PlayAddr || br.play_addr;
          const urls = playStruct?.UrlList || playStruct?.url_list || [];
          const w = playStruct?.Width || videoObj.width || 0;
          const h = playStruct?.Height || videoObj.height || 0;
          const bitrate = br.Bitrate || br.bitrate || 0;
          const codec = br.CodecType || br.codec_type || '';
          for (const u of urls) {
            if (u && !u.includes('watermark')) {
              addVariant(u, w, h, bitrate, codec);
            }
          }
        }
      }

      const directPlayUrls = [];
      if (typeof videoObj.playAddr === 'string') directPlayUrls.push(videoObj.playAddr);
      if (Array.isArray(videoObj.playAddr?.UrlList)) directPlayUrls.push(...videoObj.playAddr.UrlList);
      if (Array.isArray(videoObj.playAddr?.urlList)) directPlayUrls.push(...videoObj.playAddr.urlList);
      if (Array.isArray(videoObj.play_addr?.url_list)) directPlayUrls.push(...videoObj.play_addr.url_list);
      if (Array.isArray(videoObj.PlayAddrStruct?.UrlList)) directPlayUrls.push(...videoObj.PlayAddrStruct.UrlList);

      for (const u of directPlayUrls) {
        addVariant(u, videoObj.width, videoObj.height, videoObj.bitrate || 1500000, 'h264');
      }

      // Sort: prefer standard H.264 playable MP4s, highest resolution / bitrate first
      variants.sort((a, b) => {
        if (b.height !== a.height) return b.height - a.height;
        if (b.codecScore !== a.codecScore) return b.codecScore - a.codecScore;
        return b.bitrate - a.bitrate;
      });
    }

    const images = [];
    const rawImages = imagePost?.images || [];
    for (const imgEntry of rawImages) {
      const urls = imgEntry?.imageURL?.urlList || imgEntry?.display_image?.url_list || [];
      if (urls.length > 0) {
        images.push(urls[0]);
      }
    }

    if (variants.length === 0 && images.length === 0) return null;

    const poster = videoObj?.originCover || videoObj?.cover || videoObj?.dynamicCover || images[0] || '';
    const record = {
      platform: 'tiktok',
      id: id ? String(id) : '',
      noWatermark: true,
      variants,
      images,
      poster,
      title: (item.desc || '').slice(0, 60)
    };

    storeMediaRecord([id], record);
    return record;
  }

  function scanTikTokObject(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 14) return;

    if ((obj.id || obj.aweme_id) && (obj.video || obj.imagePost || obj.image_post_info)) {
      const rec = extractTikTokItem(obj);
      if (rec) broadcastMedia(rec);
    }

    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        scanTikTokObject(obj[i], depth + 1);
      }
    } else {
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k !== 'parent' && k !== '__proto__' && k !== 'window') {
          scanTikTokObject(obj[k], depth + 1);
        }
      }
    }
  }

  function parseTikTokDomScripts() {
    const scriptIds = ['__UNIVERSAL_DATA_FOR_REHYDRATION__', 'SIGI_STATE'];
    for (const sid of scriptIds) {
      const el = document.getElementById(sid);
      if (el && el.textContent) {
        try {
          const json = JSON.parse(el.textContent);
          scanTikTokObject(json);
        } catch {}
      }
    }
  }

  // =========================================================================
  // 2. INSTAGRAM & THREADS (Original Video MP4 & High-Res Photo Extractor)
  // =========================================================================
  function extractMetaMediaNode(node) {
    if (!node || typeof node !== 'object') return null;

    const variants = [];
    const seenUrls = new Set();

    const addVid = (url, w, h) => {
      if (!url || typeof url !== 'string' || !url.startsWith('http') || seenUrls.has(url)) return;
      seenUrls.add(url);
      variants.push({
        url,
        width: Number(w) || 0,
        height: Number(h) || 0,
        label: formatResLabel(w, h, 2000000)
      });
    };

    if (Array.isArray(node.video_versions)) {
      for (const v of node.video_versions) {
        addVid(v.url, v.width, v.height);
      }
    }
    if (typeof node.video_url === 'string') {
      addVid(node.video_url, node.original_width || node.dimensions?.width, node.original_height || node.dimensions?.height);
    }

    variants.sort((a, b) => (b.width * b.height) - (a.width * a.height));

    let bestImage = '';
    if (Array.isArray(node.image_versions2?.candidates) && node.image_versions2.candidates.length > 0) {
      const sortedImgs = [...node.image_versions2.candidates]
        .filter(c => c && c.url)
        .sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)));
      if (sortedImgs[0]) bestImage = sortedImgs[0].url;
    } else if (typeof node.display_url === 'string') {
      bestImage = node.display_url;
    }

    if (variants.length === 0 && !bestImage) return null;

    const pk = node.pk || (typeof node.id === 'string' ? node.id.split('_')[0] : node.id);
    const code = node.code || node.shortcode;
    const record = {
      platform: isThreads ? 'threads' : 'instagram',
      id: pk ? String(pk) : (code ? String(code) : ''),
      code: code ? String(code) : '',
      variants,
      images: bestImage ? [bestImage] : [],
      poster: bestImage,
      title: node.caption?.text ? String(node.caption.text).slice(0, 60) : ''
    };

    const keys = [pk, code, node.id];
    if (bestImage) {
      const imgKey = getUrlKey(bestImage);
      if (imgKey) keys.push(`img:${imgKey}`);
    }
    storeMediaRecord(keys, record);
    return record;
  }

  function scanMetaObject(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 18) return;

    if (Array.isArray(obj.video_versions) || typeof obj.video_url === 'string' || Array.isArray(obj.image_versions2?.candidates)) {
      const rec = extractMetaMediaNode(obj);
      if (rec && rec.variants.length > 0) {
        broadcastMedia(rec);
      }
    }

    if (Array.isArray(obj.carousel_media)) {
      for (const child of obj.carousel_media) {
        scanMetaObject(child, depth + 1);
      }
    }

    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        scanMetaObject(obj[i], depth + 1);
      }
    } else {
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k !== 'parent' && k !== '__proto__' && k !== 'window') {
          scanMetaObject(obj[k], depth + 1);
        }
      }
    }
  }

  let parsedMetaScriptsCount = 0;
  function parseMetaRelayScripts() {
    const scripts = document.querySelectorAll('script[type="application/json"]');
    if (scripts.length === parsedMetaScriptsCount) return;
    parsedMetaScriptsCount = scripts.length;
    for (const s of scripts) {
      const txt = s.textContent;
      if (!txt || (!txt.includes('video_versions') && !txt.includes('video_url') && !txt.includes('image_versions2'))) continue;
      try {
        const json = JSON.parse(txt);
        scanMetaObject(json);
      } catch {}
    }
  }

  // =========================================================================
  // 3. YOUTUBE (Streaming Formats & Metadata Extractor)
  // =========================================================================
  function getYouTubePlayerData(requestedVideoId) {
    let playerResp = null;
    try {
      const player = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
      if (player && typeof player.getPlayerResponse === 'function') {
        playerResp = player.getPlayerResponse();
      }
    } catch {}

    if (!playerResp && window.ytInitialPlayerResponse) {
      playerResp = window.ytInitialPlayerResponse;
    }

    if (!playerResp || !playerResp.videoDetails) return null;
    const vidId = playerResp.videoDetails.videoId;
    if (requestedVideoId && vidId && vidId !== requestedVideoId) return null;

    const formats = Array.isArray(playerResp.streamingData?.formats) ? playerResp.streamingData.formats : [];
    const directMp4s = formats
      .filter(f => f.url && !f.signatureCipher && !f.cipher && (!f.mimeType || f.mimeType.includes('video/mp4')))
      .sort((a, b) => (b.height || 0) - (a.height || 0))
      .map(f => ({
        url: f.url,
        width: f.width || 0,
        height: f.height || 0,
        label: f.qualityLabel || formatResLabel(f.width, f.height, f.bitrate)
      }));

    return {
      platform: 'youtube',
      id: vidId,
      title: playerResp.videoDetails.title || '',
      variants: directMp4s,
      poster: `https://i.ytimg.com/vi/${vidId}/maxresdefault.jpg`
    };
  }

  // =========================================================================
  // 4. REACT FIBER FALLBACK (TikTok, Instagram, Threads)
  // =========================================================================
  function extractFromReactFiber(startEl) {
    try {
      let cur = startEl;
      let hop = 0;
      while (cur && cur !== document.body && hop < 14) {
        const reactKeys = Object.keys(cur).filter(k => k.startsWith('__reactFiber$') || k.startsWith('__reactProps$'));
        for (const rk of reactKeys) {
          let node = cur[rk];
          let depth = 0;
          while (node && depth < 40) {
            const props = node.memoizedProps || node;
            if (props && typeof props === 'object') {
              if (isTikTok) {
                const cand = props.item || props.data || props.itemInfo?.itemStruct || props.videoData;
                if (cand && (cand.video || cand.imagePost)) {
                  const rec = extractTikTokItem(cand);
                  if (rec) return rec;
                }
              }
              if (isMeta) {
                const cand = props.media || props.item || props.post || props.threadItem?.post;
                if (cand && (cand.video_versions || cand.video_url || cand.image_versions2)) {
                  const rec = extractMetaMediaNode(cand);
                  if (rec) return rec;
                }
                if (props.video_versions || props.video_url) {
                  const rec = extractMetaMediaNode(props);
                  if (rec) return rec;
                }
              }
            }
            node = node.return;
            depth++;
          }
        }
        cur = cur.parentElement;
        hop++;
      }
    } catch {}
    return null;
  }

  // =========================================================================
  // 5. NETWORK HOOKS (fetch & XMLHttpRequest)
  // =========================================================================
  function processApiPayload(url, jsonData) {
    if (!jsonData) return;
    if (isTikTok && (url.includes('/api/') || url.includes('tiktok.com'))) {
      scanTikTokObject(jsonData);
    } else if (isMeta && (url.includes('graphql') || url.includes('/api/'))) {
      scanMetaObject(jsonData);
    }
  }

  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      const shouldInspect =
        (isTikTok && url.includes('/api/')) ||
        (isMeta && (url.includes('graphql') || url.includes('/api/v1/')));

      if (shouldInspect) {
        const clone = response.clone();
        clone.text().then(txt => {
          // Instagram / Threads sometimes prefix JSON with "for (;;);"
          const clean = txt.startsWith('for (;;);') ? txt.slice(9) : txt;
          // Handle newline-delimited GraphQL JSON chunks
          for (const line of clean.split('\n')) {
            const trimmed = line.trim();
            if (trimmed.startsWith('{')) {
              try {
                processApiPayload(url, JSON.parse(trimmed));
              } catch {}
            }
          }
        }).catch(() => {});
      }
    } catch {}
    return response;
  };

  const originalXhrOpen = XMLHttpRequest.prototype.open;
  const originalXhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__qm_social_url = typeof url === 'string' ? url : '';
    return originalXhrOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', function () {
      try {
        const url = this.__qm_social_url || '';
        const shouldInspect =
          (isTikTok && url.includes('/api/')) ||
          (isMeta && (url.includes('graphql') || url.includes('/api/v1/')));
        if (!shouldInspect || !this.responseText) return;
        const clean = this.responseText.startsWith('for (;;);') ? this.responseText.slice(9) : this.responseText;
        for (const line of clean.split('\n')) {
          const trimmed = line.trim();
          if (trimmed.startsWith('{')) {
            try {
              processApiPayload(url, JSON.parse(trimmed));
            } catch {}
          }
        }
      } catch {}
    });
    return originalXhrSend.apply(this, arguments);
  };

  // =========================================================================
  // 6. REQUEST HANDLER FROM CONTENT SCRIPT
  // =========================================================================
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.type !== 'QM_REQUEST_SOCIAL_MEDIA') return;

    const { platform, id, code, posterUrl, requestId } = e.data;

    if (isYouTube || platform === 'youtube') {
      const ytData = getYouTubePlayerData(id);
      if (ytData) {
        window.postMessage({ type: 'QM_SOCIAL_MEDIA_DATA', requestId, data: ytData }, '*');
      }
      return;
    }

    if (isTikTok) {
      if (id && mediaCache.has(String(id))) {
        window.postMessage({ type: 'QM_SOCIAL_MEDIA_DATA', requestId, data: mediaCache.get(String(id)) }, '*');
        return;
      }
      parseTikTokDomScripts();
      if (id && mediaCache.has(String(id))) {
        window.postMessage({ type: 'QM_SOCIAL_MEDIA_DATA', requestId, data: mediaCache.get(String(id)) }, '*');
        return;
      }
      // Try finding matching link or xgwrapper in DOM for React Fiber lookup
      const selectors = [];
      if (id) {
        selectors.push(`a[href*="/video/${id}"]`, `a[href*="/photo/${id}"]`, `[id$="-${id}"]`);
      }
      if (selectors.length > 0) {
        const el = document.querySelector(selectors.join(','));
        if (el) {
          const rec = extractFromReactFiber(el);
          if (rec) {
            window.postMessage({ type: 'QM_SOCIAL_MEDIA_DATA', requestId, data: rec }, '*');
            return;
          }
        }
      }
    }

    if (isMeta) {
      parseMetaRelayScripts();
      const lookupKeys = [id, code];
      if (posterUrl) {
        const pk = getUrlKey(posterUrl);
        if (pk) lookupKeys.push(`poster:${pk}`, `img:${pk}`);
      }
      for (const k of lookupKeys) {
        if (k && mediaCache.has(String(k))) {
          window.postMessage({ type: 'QM_SOCIAL_MEDIA_DATA', requestId, data: mediaCache.get(String(k)) }, '*');
          return;
        }
      }

      // React Fiber lookup from matching link or video/img element
      let targetEl = null;
      if (code) {
        targetEl = document.querySelector(`a[href*="/${code}"]`);
      }
      if (!targetEl && posterUrl) {
        const pk = getUrlKey(posterUrl);
        if (pk) {
          targetEl = document.querySelector(`video[poster*="${pk}"], img[src*="${pk}"]`);
        }
      }
      if (!targetEl) {
        // Fallback: inspect visible video elements
        const vids = document.querySelectorAll('video');
        for (const v of vids) {
          const rec = extractFromReactFiber(v);
          if (rec) {
            if (rec.variants?.length > 0) {
              broadcastMedia(rec);
            }
          }
        }
      } else {
        const rec = extractFromReactFiber(targetEl);
        if (rec) {
          window.postMessage({ type: 'QM_SOCIAL_MEDIA_DATA', requestId, data: rec }, '*');
        }
      }
    }
  });
})();
