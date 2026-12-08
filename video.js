'use strict';
// 動画の読み込み・表紙にする場面の取り出し（動画そのものは変えない）
const Video = (() => {
  const LIMIT = 50 * 1024 * 1024; // 1本の上限（50MB）
  const MIME = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', '3gp': 'video/3gpp', mkv: 'video/x-matroska' };
  const extOf = name => (String(name || '').split('.').pop() || '').toLowerCase();
  const isVideoFile = f => /^video\//.test(f.type) || !!MIME[extOf(f.name)];
  const mimeOf = f => (/^video\//.test(f.type) ? f.type : MIME[extOf(f.name)] || 'video/mp4');
  const fileExt = mime => ({ 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp', 'video/x-matroska': 'mkv' }[mime] || 'mp4');

  // 0:07 のような表示
  function fmt(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
  }

  // 実際に見せる長さ（はじめ・おわりを指定していれば、その分）
  function span(v) {
    if (!v) return 0;
    const end = v.end > 0 ? v.end : v.duration;
    return Math.max(0, (end || 0) - (v.start || 0));
  }

  // 再生できない形式のときに出す、仮の表紙
  function placeholder(w = 960) {
    const c = document.createElement('canvas');
    c.width = w; c.height = Math.round(w * 9 / 16);
    const x = c.getContext('2d');
    x.fillStyle = '#3d3530';
    x.fillRect(0, 0, c.width, c.height);
    x.font = `${Math.round(c.height * 0.4)}px sans-serif`;
    x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillText('🎬', c.width / 2, c.height / 2);
    return c;
  }

  // 動画を読み込む（長さ・大きさが分かるところまで）
  function load(blob) {
    return new Promise((res, rej) => {
      const v = document.createElement('video');
      const url = URL.createObjectURL(blob);
      v.muted = true; v.playsInline = true; v.preload = 'auto';
      v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
      let done = false;
      const fin = ok => {
        if (done) return;
        done = true; clearTimeout(t);
        if (ok) res({ v, url });
        else { URL.revokeObjectURL(url); rej(new Error('この端末では読み込めない動画です')); }
      };
      const t = setTimeout(() => fin(false), 20000);
      v.onloadedmetadata = () => fin(true);
      v.onerror = () => fin(false);
      v.src = url;
      v.load();
    });
  }

  function seek(v, t) {
    return new Promise(res => {
      const to = setTimeout(res, 5000);
      v.onseeked = () => { clearTimeout(to); res(); };
      try { v.currentTime = t; } catch { clearTimeout(to); res(); }
    });
  }

  // いま映っている場面を、絵にする
  function frame(v, maxSide = 960) {
    if (!v.videoWidth) return placeholder(maxSide);
    const s = Math.min(1, maxSide / Math.max(v.videoWidth, v.videoHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(v.videoWidth * s));
    c.height = Math.max(1, Math.round(v.videoHeight * s));
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    return c;
  }

  // t秒の場面を表紙の絵にして返す（長さも一緒に調べる）
  async function poster(blob, t = 0.5, maxSide = 960) {
    const { v, url } = await load(blob);
    try {
      const d = isFinite(v.duration) ? v.duration : 0;
      const tt = d ? Math.min(Math.max(0, t), Math.max(0, d - 0.1)) : 0;
      await seek(v, tt);
      return { canvas: frame(v, maxSide), duration: d, t: tt, width: v.videoWidth, height: v.videoHeight };
    } finally {
      URL.revokeObjectURL(url);
      v.removeAttribute('src');
      v.load();
    }
  }

  return { LIMIT, isVideoFile, mimeOf, fileExt, fmt, span, placeholder, frame, poster };
})();
