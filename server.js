import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp as initializeAdminApp, getApps } from 'firebase-admin/app';
import { getFirestore as getAdminFirestore, Timestamp } from 'firebase-admin/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

const firebaseConfig = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'firebase-applet-config.json'), 'utf8')
);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.xml': 'application/rss+xml; charset=utf-8',
  '.ico': 'image/x-icon',
};

let adminDb = null;
try {
  const adminApp = getApps().length
    ? getApps()[0]
    : initializeAdminApp({ projectId: firebaseConfig.projectId });
  adminDb = getAdminFirestore(adminApp, firebaseConfig.firestoreDatabaseId);
} catch (err) {
  console.warn('Admin Firestore initialization deferred:', err?.message || err);
}

let seedPromise = null;
async function ensureSeedPost() {
  if (!adminDb) return;
  if (seedPromise) return seedPromise;

  seedPromise = (async () => {
    try {
      const existing = await adminDb.collection('posts').limit(1).get();
      if (!existing.empty) return;

      const now = Timestamp.now();
      await adminDb.collection('posts').doc('hello-world').set({
        title: 'Hello World',
        slug: 'hello-world',
        excerpt: '春天的第一篇记录。欢迎来到 spring.cloud.run——一个随时随地可写、可读的极简个人空间。',
        content: [
          '春风拂过屏幕，第一篇文章落地生根。',
          '',
          '这是 **spring.cloud.run** 的第一篇测试文章。这里没有算法推荐，也没有冗杂的社交干扰，只保留最纯粹的排版、清晰的阅读体验，以及随时记录灵感的入口。',
          '',
          '## 为什么选择极简写作',
          '',
          '好的个人博客应当像一本摊开在书桌上的纸质笔记本：',
          '',
          '- **全终端可达**：无论在电脑、平板还是手机浏览器上，都能直接流畅阅读与写作。',
          '- **专注内容本身**：原生支持 Markdown 语法、代码高亮块、引用与标签整理。',
          '- **云端即时发布**：支持草稿箱与一键发布，写完即可生效，无需重新部署。',
          '',
          '> “写作不是为了被所有人看见，而是为了把此刻的想法留给未来的自己。”',
          '',
          '```js',
          'const spring = {',
          "  domain: 'spring.cloud.run',",
          "  status: 'online',",
          "  note: 'Hello World'",
          '};',
          'console.log(spring.note);',
          '```',
          '',
          '点击页面右上角的 **Write**，使用你的 Google 账号登录后，就可以直接编辑、删除这篇测试文章，或写下新的故事。',
        ].join('\n'),
        tags: ['Journal', 'Hello'],
        status: 'published',
        authorName: 'Snow',
        ownerId: 'system-seed',
        readingMinutes: 2,
        createdAt: now,
        updatedAt: now,
        publishedAt: now,
      });
      console.log('Seeded initial Hello World post in spring-blog-db.');
    } catch (err) {
      console.warn('Seed check skipped:', err?.message || err);
    }
  })();

  return seedPromise;
}

function serializePost(doc) {
  const d = doc.data();
  const toIso = (val) => {
    if (!val) return null;
    if (typeof val.toDate === 'function') return val.toDate().toISOString();
    if (typeof val === 'string') return val;
    return null;
  };

  return {
    id: doc.id,
    title: d.title || '',
    slug: d.slug || doc.id,
    excerpt: d.excerpt || '',
    content: d.content || '',
    tags: Array.isArray(d.tags) ? d.tags : [],
    status: d.status || 'published',
    authorName: d.authorName || 'Snow',
    readingMinutes: Number(d.readingMinutes) || 1,
    createdAt: toIso(d.createdAt),
    updatedAt: toIso(d.updatedAt),
    publishedAt: toIso(d.publishedAt) || toIso(d.createdAt),
  };
}

async function listPublishedPosts() {
  if (!adminDb) return [];
  await ensureSeedPost();
  const snap = await adminDb
    .collection('posts')
    .where('status', '==', 'published')
    .get();
  const posts = snap.docs.map(serializePost);
  posts.sort((a, b) => {
    const ta = new Date(a.publishedAt || a.createdAt || 0).getTime();
    const tb = new Date(b.publishedAt || b.createdAt || 0).getTime();
    return tb - ta;
  });
  return posts;
}

function escapeXml(str) {
  return String(str || '').replace(/[<>&'"]/g, (ch) => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    "'": '&apos;',
    '"': '&quot;',
  }[ch]));
}

function buildRssXml(posts, baseUrl) {
  const items = posts
    .map((p) => {
      const link = `${baseUrl}/post/${encodeURIComponent(p.slug)}`;
      const pubDate = p.publishedAt ? new Date(p.publishedAt).toUTCString() : new Date().toUTCString();
      return `    <item>
      <title>${escapeXml(p.title)}</title>
      <link>${escapeXml(link)}</link>
      <guid isPermaLink="true">${escapeXml(link)}</guid>
      <pubDate>${escapeXml(pubDate)}</pubDate>
      <description>${escapeXml(p.excerpt || p.content.slice(0, 220))}</description>
    </item>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>SPRING.CLOUD.RUN</title>
    <link>${escapeXml(baseUrl)}</link>
    <description>Minimalist personal journal by Snow.</description>
    <language>zh-cn</language>
${items}
  </channel>
</rss>`;
}

function serveFile(filePath, req, res) {
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const cache = ext === '.html' ? 'no-cache' : 'public, max-age=300';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Cache-Control': cache,
      'X-Content-Type-Options': 'nosniff',
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  if (!req.url) {
    res.writeHead(400);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(parsedUrl.pathname);

  // Public published-posts API (ensures fast reading on any device/network)
  if (pathname === '/api/posts' && req.method === 'GET') {
    try {
      const posts = await listPublishedPosts();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ posts }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'Failed to load posts' }));
    }
    return;
  }

  if (pathname.startsWith('/api/posts/') && req.method === 'GET') {
    const slug = pathname.slice('/api/posts/'.length).trim();
    try {
      const posts = await listPublishedPosts();
      const post = posts.find((p) => p.slug === slug || p.id === slug);
      if (!post) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Post not found' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ post }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'Failed to load post' }));
    }
    return;
  }

  if (pathname === '/feed.xml' && req.method === 'GET') {
    try {
      const posts = await listPublishedPosts();
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const baseUrl = `${proto}://${req.headers.host || 'spring.cloud.run'}`;
      const xml = buildRssXml(posts, baseUrl);
      res.writeHead(200, {
        'Content-Type': 'application/rss+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=120',
      });
      res.end(xml);
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('RSS unavailable');
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  // Static files inside public/
  const candidate = path.resolve(PUBLIC_DIR, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (candidate.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    serveFile(candidate, req, res);
    return;
  }

  // SPA fallback for /, /post/:slug, /about, /admin
  serveFile(path.join(PUBLIC_DIR, 'index.html'), req, res);
});

server.listen(PORT, HOST, () => {
  console.log(`Spring Blog server listening at http://localhost:${PORT}`);
  ensureSeedPost().catch(() => {});
});
