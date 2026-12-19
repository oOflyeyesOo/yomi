const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { parseAnimeVideos } = require('../src/parsers/animeVideos');

const read = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf-8');

// ---- 31240: 2 trailers, 3 music videos, no episode videos ----
const v = parseAnimeVideos(read('anime_31240_videos.html'), { id: 31240 });
assert.deepStrictEqual(v.promo.map((p) => p.title), ['PV 1', 'CM 1 Animax version']);
assert.deepStrictEqual(v.promo[0].trailer, {
  youtube_id: 'vFfXjuVA1Jk',
  url: 'https://www.youtube.com/watch?v=vFfXjuVA1Jk',
  embed_url: 'https://www.youtube-nocookie.com/embed/vFfXjuVA1Jk?enablejsapi=1&wmode=opaque&autoplay=1',
  images: {
    image_url: 'https://img.youtube.com/vi/vFfXjuVA1Jk/default.jpg',
    small_image_url: 'https://img.youtube.com/vi/vFfXjuVA1Jk/sddefault.jpg',
    medium_image_url: 'https://img.youtube.com/vi/vFfXjuVA1Jk/mqdefault.jpg',
    large_image_url: 'https://img.youtube.com/vi/vFfXjuVA1Jk/hqdefault.jpg',
    maximum_image_url: 'https://img.youtube.com/vi/vFfXjuVA1Jk/maxresdefault.jpg',
  },
});
assert.strictEqual(v.musicVideos.length, 3);
assert.strictEqual(v.musicVideos[0].title, 'OP 1 (Artist ver.)');
assert.strictEqual(v.musicVideos[0].video.youtube_id, '0L02Zsr9Quc');
assert.deepStrictEqual(v.musicVideos[0].meta, { title: '"Redo"', author: 'Konomi Suzuki' });
assert.deepStrictEqual(v.episodes, []);
assert.strictEqual(v.lastPage, 1);
assert.strictEqual(v.hasNextPage, false);

// ---- 21: real episode videos, paginated ----
const onePiece = parseAnimeVideos(read('anime_21_videos.html'), { id: 21, page: 1 });
assert.strictEqual(onePiece.episodes.length, 40);
assert.deepStrictEqual(onePiece.episodes[0], {
  mal_id: 1123,
  title: "The World Shakes! The Straw Hats' Hostage Situation",
  episode: 'Episode 1123',
  url: 'https://myanimelist.net/anime/21/One_Piece/episode/1123',
  images: {
    jpg: {
      image_url:
        'https://img1.ak.crunchyroll.com/i/spire4-tmb/78569b822f4ea02100211ecffc9d8ede1743865591_large.jpg',
    },
  },
});
assert.strictEqual(onePiece.lastPage, 28);
assert.strictEqual(onePiece.hasNextPage, true);
assert.strictEqual(onePiece.musicVideos.length, 0);

const lastPage = parseAnimeVideos(read('anime_21_videos.html'), { id: 21, page: 28 });
assert.strictEqual(lastPage.lastPage, 28, 'the requested page bounds the estimate');
assert.strictEqual(lastPage.hasNextPage, false);

// ---- regression: region-blocked episode video image is null, not a TypeError ----
const bannedIcon = `<!DOCTYPE html>
<html><head><meta property="og:url" content="https://myanimelist.net/anime/21/_/video"></head>
<body><div class="video-block episode-video">
  <div class="video-list-outer"><a href="https://myanimelist.net/anime/21/One_Piece/episode/1">
    <img data-src="https://cdn.myanimelist.net/images/icon-banned-youtube.png">
    <div class="info-container"><span class="title">Episode 1<br><span class="episode-title">Title</span></span></div>
  </a></div>
</div></body></html>`;
const banned = parseAnimeVideos(bannedIcon, { id: 21 });
assert.strictEqual(banned.episodes.length, 1);
assert.deepStrictEqual(banned.episodes[0].images, { jpg: { image_url: null } });
console.log('animeVideos.parser.test.js: OK');
