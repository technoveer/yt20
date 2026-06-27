
const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

function valid(url) {
  return /youtube\.com|youtu\.be/.test(url || '');
}

function clean(name) {
  return (name || 'audio')
    .replace(/[^a-zA-Z0-9_\-. ]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 80);
}

// Maximum allowed video duration (30 minutes, in seconds)
const MAX_DURATION_SECONDS = 30 * 60;

// Fetches video metadata (title, duration, thumbnail) using yt-dlp WITHOUT
// downloading the video/audio. Used both by /api/video-info and as a
// pre-check inside /api/stream before starting the heavy conversion.
function getVideoMetadata(url) {
  return new Promise((resolve, reject) => {
    const args = [
      '--cookies', 'cookies.txt',
      '--no-playlist',
      '--no-warnings',
      '--dump-single-json',
      url
    ];

    const ytdlp = spawn('yt-dlp', args);

    let out = '';
    let err = '';

    ytdlp.stdout.on('data', d => { out += d.toString(); });
    ytdlp.stderr.on('data', d => {
      err += d.toString();
      console.log(d.toString());
    });

    ytdlp.on('close', code => {
      if (code !== 0 || !out) {
        return reject(new Error(err || 'Failed to fetch video info'));
      }
      try {
        const data = JSON.parse(out);
        let thumbnail = data.thumbnail || '';
        if (!thumbnail && Array.isArray(data.thumbnails) && data.thumbnails.length) {
          thumbnail = data.thumbnails[data.thumbnails.length - 1].url || '';
        }
        resolve({
          title: data.title || 'YouTube Audio',
          duration: data.duration || 0,
          thumbnail: thumbnail,
          videoId: data.id || ''
        });
      } catch (e) {
        reject(new Error('Failed to parse video info'));
      }
    });

    ytdlp.on('error', e => reject(e));
  });
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true });
});

app.post('/api/video-info', async (req, res) => {
  try {
    const url = req.body && req.body.url;

    if (!valid(url)) {
      return res.status(400).json({ success: false, error: 'Invalid URL' });
    }

    const info = await getVideoMetadata(url);

    res.json({
      success: true,
      title: info.title,
      duration: info.duration,
      thumbnail: info.thumbnail,
      videoId: info.videoId
    });
  } catch (e) {
    res.status(500).json({
      success: false,
      error: 'Failed to fetch video info',
      details: e.message
    });
  }
});

app.get('/api/stream', async (req, res) => {
  try {
    const url = req.query.url;
    const title = clean(req.query.title);

    if (!valid(url)) {
      return res.status(400).json({ error: 'Invalid URL' });
    }

    // Safety check: reject videos longer than 30 minutes BEFORE starting
    // the heavy yt-dlp download + ffmpeg conversion. This protects the
    // server even if the frontend's own check is somehow bypassed.
    try {
      const info = await getVideoMetadata(url);
      if (info.duration && info.duration > MAX_DURATION_SECONDS) {
        return res.status(400).json({ error: 'Video is lengthy - Convert other' });
      }
    } catch (metaErr) {
      // If we can't fetch metadata for some reason, don't block the
      // conversion - just log it and let the normal flow continue.
      console.log('Could not verify duration before streaming:', metaErr.message);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytmp3-'));
    const outputTemplate = path.join(tmpDir, '%(title)s.%(ext)s');

    const args = [
      '--cookies', 'cookies.txt',
      '-f', 'ba/bestaudio/best',
      '-x',
      '--audio-format', 'mp3',
      '--audio-quality', '0',
      '--no-playlist',
      '--no-warnings',
      '-o', outputTemplate,
      url
    ];

    const ytdlp = spawn('yt-dlp', args);

    let err = '';

    ytdlp.stderr.on('data', d => {
      err += d.toString();
      console.log(d.toString());
    });

    ytdlp.on('close', code => {

      const files = fs.readdirSync(tmpDir)
        .filter(f => f.endsWith('.mp3'));

      if (code !== 0 || files.length === 0) {
        return res.status(500).json({
          error: 'Audio conversion failed',
          details: err
        });
      }

      const mp3 = path.join(tmpDir, files[0]);
      const stat = fs.statSync(mp3);

      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="${title}.mp3"`
      });

      const stream = fs.createReadStream(mp3);

      stream.pipe(res);

      stream.on('close', () => {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch(e) {}
      });
    });

  } catch (e) {
    res.status(500).json({
      error: 'Server error',
      details: e.message
    });
  }
});

app.listen(PORT, () => {
  console.log('Server running on', PORT);
});
