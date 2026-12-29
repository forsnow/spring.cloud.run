import {
  collection,
  doc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  Timestamp,
} from 'firebase/firestore';
import {
  auth,
  db,
  ADMIN_EMAIL,
  OperationType,
  handleFirestoreError,
  isOwnerUser,
  isEmbeddedPreview,
  getStandaloneSignInUrl,
  signInWithGoogle,
  signOutUser,
  onAuthStateChanged,
} from './firebase.js';
import {
  renderMarkdown,
  estimateReadingMinutes,
  deriveExcerpt,
  slugify,
} from './markdown.js';

const state = {
  user: null,
  authReady: false,
  posts: [],
  adminPosts: [],
  loading: true,
  activeTag: null,
  searchQuery: '',
  route: { view: 'home', slug: null },
  editor: {
    editingId: null,
    createdAt: null,
    publishedAt: null,
    ownerId: null,
    mobileTab: 'write',
    confirmDelete: false,
  },
  authError: null,
};

const appEl = document.getElementById('app');
const themeBtn = document.getElementById('theme-toggle');
const progressBar = document.getElementById('reading-progress');
const navLinks = Array.from(document.querySelectorAll('[data-nav]'));

// --- Theme Management ---
function initTheme() {
  const saved = localStorage.getItem('spring-theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved === 'dark' || saved === 'light' ? saved : prefersDark ? 'dark' : 'light';
  applyTheme(theme);
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('spring-theme', theme);
  if (themeBtn) {
    themeBtn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
  }
}

themeBtn?.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
});

// --- Routing ---
function parseRoute() {
  const p = window.location.pathname.replace(/\/+$/, '') || '/';
  if (p === '/about') return { view: 'about', slug: null };
  if (p === '/admin') return { view: 'admin', slug: null };
  if (p.startsWith('/post/')) {
    return { view: 'post', slug: decodeURIComponent(p.slice('/post/'.length)) };
  }
  return { view: 'home', slug: null };
}

function navigate(pathname) {
  if (window.location.pathname !== pathname) {
    window.history.pushState({}, '', pathname);
  }
  state.route = parseRoute();
  window.scrollTo({ top: 0, behavior: 'instant' });
  render();
}

window.addEventListener('popstate', () => {
  state.route = parseRoute();
  render();
});

document.addEventListener('click', (e) => {
  const link = e.target.closest('a[data-link]');
  if (!link) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  const href = link.getAttribute('href');
  if (!href || !href.startsWith('/')) return;
  e.preventDefault();
  navigate(href);
});

// Reading progress bar on article pages
window.addEventListener(
  'scroll',
  () => {
    if (!progressBar) return;
    if (state.route.view !== 'post') {
      progressBar.style.transform = 'scaleX(0)';
      return;
    }
    const docHeight = document.documentElement.scrollHeight - window.innerHeight;
    const ratio = docHeight > 0 ? Math.max(0, Math.min(1, window.scrollY / docHeight)) : 0;
    progressBar.style.transform = `scaleX(${ratio})`;
  },
  { passive: true }
);

// --- Data Layer ---
function normalizeDoc(id, data) {
  const toDate = (v) => {
    if (!v) return null;
    if (typeof v.toDate === 'function') return v.toDate();
    if (typeof v === 'string') return new Date(v);
    if (v instanceof Date) return v;
    return null;
  };
  return {
    id,
    title: data.title || '',
    slug: data.slug || id,
    excerpt: data.excerpt || '',
    content: data.content || '',
    tags: Array.isArray(data.tags) ? data.tags : [],
    status: data.status || 'published',
    authorName: data.authorName || 'Snow',
    ownerId: data.ownerId || '',
    readingMinutes: Number(data.readingMinutes) || 1,
    createdAt: toDate(data.createdAt),
    updatedAt: toDate(data.updatedAt),
    publishedAt: toDate(data.publishedAt) || toDate(data.createdAt),
    rawCreatedAt: data.createdAt || null,
    rawPublishedAt: data.publishedAt || null,
  };
}

function sortPosts(list) {
  return [...list].sort((a, b) => {
    const ta = (a.publishedAt || a.updatedAt || a.createdAt || new Date(0)).getTime();
    const tb = (b.publishedAt || b.updatedAt || b.createdAt || new Date(0)).getTime();
    return tb - ta;
  });
}

async function fetchPublishedPosts() {
  // Prefer fast server API first so visitors on any global/restricted network load instantaneously,
  // while syncing with Firestore Web SDK as well.
  try {
    const res = await fetch('/api/posts', { cache: 'no-store' });
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json.posts)) {
        state.posts = sortPosts(json.posts.map((p) => normalizeDoc(p.id, p)));
        state.loading = false;
        render();
      }
    }
  } catch {
    // Fallback directly to client Firestore SDK below
  }

  try {
    const q = query(collection(db, 'posts'), where('status', '==', 'published'));
    const snap = await getDocs(q);
    if (!snap.empty || state.posts.length === 0) {
      state.posts = sortPosts(snap.docs.map((d) => normalizeDoc(d.id, d.data())));
    }
  } catch (err) {
    if (state.posts.length === 0) {
      try {
        handleFirestoreError(err, OperationType.LIST, 'posts');
      } catch {
        // Error logged structurally; keep UI graceful
      }
    }
  } finally {
    state.loading = false;
    render();
  }
}

async function fetchAdminPosts() {
  if (!isOwnerUser(state.user)) {
    state.adminPosts = [];
    return;
  }
  try {
    const snap = await getDocs(collection(db, 'posts'));
    state.adminPosts = sortPosts(snap.docs.map((d) => normalizeDoc(d.id, d.data())));
    state.posts = sortPosts(state.adminPosts.filter((p) => p.status === 'published'));
    render();
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'posts');
  }
}

async function savePostFromForm(formEl, desiredStatus) {
  if (!auth.currentUser) {
    await triggerSignIn();
    if (!auth.currentUser) return;
  }
  if (!isOwnerUser(auth.currentUser)) {
    showToast(`Only ${ADMIN_EMAIL} can publish posts.`);
    return;
  }

  const title = formEl.querySelector('#ed-title').value.trim();
  const slugInput = formEl.querySelector('#ed-slug').value.trim();
  const excerptInput = formEl.querySelector('#ed-excerpt').value.trim();
  const tagsInput = formEl.querySelector('#ed-tags').value;
  const content = formEl.querySelector('#ed-content').value.trim();

  if (!title) {
    showToast('Please enter a title.');
    formEl.querySelector('#ed-title').focus();
    return;
  }
  if (!content) {
    showToast('Please write some content first.');
    formEl.querySelector('#ed-content').focus();
    return;
  }

  const slug = slugify(slugInput || title);
  const tags = tagsInput
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 10)
    .map((t) => t.slice(0, 32));
  const excerpt = (excerptInput || deriveExcerpt(content, 160)).slice(0, 400);
  const readingMinutes = estimateReadingMinutes(content);
  const now = Timestamp.now();

  const isEditing = Boolean(state.editor.editingId);
  const docId = isEditing ? state.editor.editingId : slug;
  const docRef = doc(db, 'posts', docId);

  const saveBtn = formEl.querySelector('#ed-publish-btn');
  const draftBtn = formEl.querySelector('#ed-draft-btn');
  if (saveBtn) saveBtn.disabled = true;
  if (draftBtn) draftBtn.disabled = true;

  try {
    if (isEditing) {
      const updatePayload = {
        title: title.slice(0, 200),
        slug,
        excerpt,
        content: content.slice(0, 100000),
        tags,
        status: desiredStatus,
        authorName: auth.currentUser.displayName?.slice(0, 80) || 'Snow',
        readingMinutes,
        updatedAt: now,
      };
      if (desiredStatus === 'published' && !state.editor.publishedAt) {
        updatePayload.publishedAt = now;
      }
      await updateDoc(docRef, updatePayload);
      showToast(desiredStatus === 'published' ? 'Published update.' : 'Draft saved.');
    } else {
      const createPayload = {
        title: title.slice(0, 200),
        slug,
        excerpt,
        content: content.slice(0, 100000),
        tags,
        status: desiredStatus,
        authorName: auth.currentUser.displayName?.slice(0, 80) || 'Snow',
        ownerId: auth.currentUser.uid,
        readingMinutes,
        createdAt: now,
        updatedAt: now,
      };
      if (desiredStatus === 'published') {
        createPayload.publishedAt = now;
      }
      await setDoc(docRef, createPayload);
      state.editor.editingId = docId;
      state.editor.createdAt = now;
      state.editor.publishedAt = desiredStatus === 'published' ? now : null;
      state.editor.ownerId = auth.currentUser.uid;
      showToast(desiredStatus === 'published' ? 'Published!' : 'Draft created.');
    }
    await fetchAdminPosts();
  } catch (err) {
    try {
      handleFirestoreError(err, isEditing ? OperationType.UPDATE : OperationType.CREATE, `posts/${docId}`);
    } catch {
      showToast('Save failed. Check permissions or field limits.');
    }
  } finally {
    if (saveBtn) saveBtn.disabled = false;
    if (draftBtn) draftBtn.disabled = false;
  }
}

async function deleteEditingPost() {
  if (!state.editor.editingId || !isOwnerUser(auth.currentUser)) return;
  const docId = state.editor.editingId;
  try {
    await deleteDoc(doc(db, 'posts', docId));
    resetEditor();
    showToast('Post deleted.');
    await fetchAdminPosts();
  } catch (err) {
    try {
      handleFirestoreError(err, OperationType.DELETE, `posts/${docId}`);
    } catch {
      showToast('Could not delete post.');
    }
  }
}

function resetEditor() {
  state.editor = {
    editingId: null,
    createdAt: null,
    publishedAt: null,
    ownerId: null,
    mobileTab: 'write',
    confirmDelete: false,
  };
}

function loadPostIntoEditor(post) {
  state.editor = {
    editingId: post.id,
    createdAt: post.rawCreatedAt || null,
    publishedAt: post.rawPublishedAt || null,
    ownerId: post.ownerId || null,
    mobileTab: 'write',
    confirmDelete: false,
  };
  render();
  const titleEl = document.getElementById('ed-title');
  const slugEl = document.getElementById('ed-slug');
  const excerptEl = document.getElementById('ed-excerpt');
  const tagsEl = document.getElementById('ed-tags');
  const contentEl = document.getElementById('ed-content');
  if (titleEl) titleEl.value = post.title;
  if (slugEl) slugEl.value = post.slug;
  if (excerptEl) excerptEl.value = post.excerpt;
  if (tagsEl) tagsEl.value = (post.tags || []).join(', ');
  if (contentEl) contentEl.value = post.content;
  updateLivePreview();
}

function exportAllPostsAsMarkdown() {
  const source = state.adminPosts.length ? state.adminPosts : state.posts;
  if (!source.length) {
    showToast('No posts to export.');
    return;
  }
  const bundle = source
    .map((p) => {
      const dateStr = formatDate(p.publishedAt || p.createdAt);
      return `---\ntitle: "${p.title.replace(/"/g, '\\"')}"\nslug: "${p.slug}"\ndate: "${dateStr}"\nstatus: "${p.status}"\ntags: [${p.tags.map((t) => `"${t}"`).join(', ')}]\n---\n\n${p.content}\n`;
    })
    .join('\n\n<!-- === -->\n\n');
  const blob = new Blob([bundle], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `spring-journal-backup-${new Date().toISOString().slice(0, 10)}.md`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('Exported Markdown backup.');
}

// --- Auth ---
async function triggerSignIn() {
  state.authError = null;
  try {
    await signInWithGoogle();
  } catch (err) {
    const code = err?.code || '';
    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/popup-closed-by-user' ||
      code === 'auth/cancelled-popup-request' ||
      code === 'auth/unauthorized-domain'
    ) {
      state.authError = { code, message: err?.message || 'Sign-in popup could not complete.' };
    } else {
      state.authError = { code, message: err?.message || 'Sign-in failed.' };
    }
    render();
  }
}

onAuthStateChanged(auth, async (user) => {
  state.user = user;
  state.authReady = true;
  state.authError = null;
  if (isOwnerUser(user)) {
    await fetchAdminPosts();
  } else {
    state.adminPosts = [];
    render();
  }
});

// --- Helpers ---
function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function formatDate(d) {
  if (!d || Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

let toastTimer = null;
function showToast(msg) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('is-visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-visible'), 2800);
}

// --- Views ---
function syncNavHighlight() {
  for (const link of navLinks) {
    const target = link.dataset.nav;
    const isActive =
      (target === 'home' && (state.route.view === 'home' || state.route.view === 'post')) ||
      (target === state.route.view);
    link.classList.toggle('is-active', isActive);
  }
}

function renderHome() {
  document.title = 'SPRING.CLOUD.RUN';

  const allTags = Array.from(
    new Set(state.posts.flatMap((p) => p.tags || []))
  ).slice(0, 12);

  const filtered = state.posts.filter((p) => {
    const tagMatch = !state.activeTag || (p.tags || []).includes(state.activeTag);
    const q = state.searchQuery.trim().toLowerCase();
    const textMatch =
      !q ||
      p.title.toLowerCase().includes(q) ||
      p.excerpt.toLowerCase().includes(q) ||
      (p.tags || []).some((t) => t.toLowerCase().includes(q));
    return tagMatch && textMatch;
  });

  const tagBar = allTags.length
    ? `<div class="filter-bar">
        <div class="tag-pills" role="group" aria-label="Filter by tag">
          <button type="button" class="tag-pill ${!state.activeTag ? 'is-active' : ''}" data-tag="">All</button>
          ${allTags
            .map(
              (t) =>
                `<button type="button" class="tag-pill ${state.activeTag === t ? 'is-active' : ''}" data-tag="${escapeHtml(t)}">${escapeHtml(t)}</button>`
            )
            .join('')}
        </div>
        <div class="search-wrap">
          <input type="search" id="post-search" class="search-input" placeholder="Search…" value="${escapeHtml(state.searchQuery)}" aria-label="Search articles" />
        </div>
      </div>`
    : '';

  let listHtml = '';
  if (state.loading && state.posts.length === 0) {
    listHtml = `<div class="empty-state">Loading notes…</div>`;
  } else if (filtered.length === 0) {
    listHtml = `<div class="empty-state">No matching articles yet.</div>`;
  } else {
    listHtml = `<div class="post-list">
      ${filtered
        .map(
          (p) => `
        <article class="post-item">
          <div class="post-item__meta">
            <time datetime="${formatDate(p.publishedAt)}">${formatDate(p.publishedAt)}</time>
            <span class="dot" aria-hidden="true">·</span>
            <span>${p.readingMinutes} min read</span>
            ${
              p.tags.length
                ? `<span class="dot" aria-hidden="true">·</span><span class="post-item__tags">${p.tags.map(escapeHtml).join(' / ')}</span>`
                : ''
            }
          </div>
          <h2 class="post-item__title">
            <a href="/post/${encodeURIComponent(p.slug)}" data-link>${escapeHtml(p.title)}</a>
          </h2>
          ${p.excerpt ? `<p class="post-item__excerpt">${escapeHtml(p.excerpt)}</p>` : ''}
        </article>`
        )
        .join('')}
    </div>`;
  }

  appEl.innerHTML = `
    <section class="intro">
      <p class="intro__lead">Quiet notes, essays &amp; seasonal dispatches.</p>
    </section>
    ${tagBar}
    ${listHtml}
  `;

  for (const btn of appEl.querySelectorAll('.tag-pill')) {
    btn.addEventListener('click', () => {
      state.activeTag = btn.dataset.tag || null;
      renderHome();
    });
  }

  const searchInput = document.getElementById('post-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      const caret = e.target.selectionStart;
      renderHome();
      const restored = document.getElementById('post-search');
      if (restored) {
        restored.focus();
        restored.setSelectionRange(caret, caret);
      }
    });
  }
}

function renderPost(slug) {
  const pool = isOwnerUser(state.user) && state.adminPosts.length ? state.adminPosts : state.posts;
  const post = pool.find((p) => p.slug === slug || p.id === slug);

  if (!post) {
    if (state.loading) {
      appEl.innerHTML = `<div class="empty-state">Loading article…</div>`;
      return;
    }
    document.title = 'Not Found — SPRING.CLOUD.RUN';
    appEl.innerHTML = `
      <div class="empty-state">
        <p>Article not found.</p>
        <a href="/" class="text-link" data-link>← Back to all articles</a>
      </div>`;
    return;
  }

  document.title = `${post.title} — SPRING.CLOUD.RUN`;
  const renderedBody = renderMarkdown(post.content);

  const pubIndex = state.posts.findIndex((p) => p.slug === post.slug);
  const newer = pubIndex > 0 ? state.posts[pubIndex - 1] : null;
  const older = pubIndex >= 0 && pubIndex < state.posts.length - 1 ? state.posts[pubIndex + 1] : null;

  appEl.innerHTML = `
    <article class="article">
      <div class="article__nav">
        <a href="/" class="back-link" data-link>← All Articles</a>
        ${
          isOwnerUser(state.user)
            ? `<button type="button" class="subtle-btn" id="edit-this-post">Edit</button>`
            : ''
        }
      </div>

      <header class="article__header">
        <div class="article__meta">
          <time datetime="${formatDate(post.publishedAt)}">${formatDate(post.publishedAt)}</time>
          <span class="dot" aria-hidden="true">·</span>
          <span>${post.readingMinutes} min read</span>
          ${post.status === 'draft' ? `<span class="draft-badge">DRAFT</span>` : ''}
        </div>
        <h1 class="article__title">${escapeHtml(post.title)}</h1>
        ${
          post.tags.length
            ? `<div class="article__tags">${post.tags.map((t) => `<span class="chip">${escapeHtml(t)}</span>`).join('')}</div>`
            : ''
        }
      </header>

      <div class="prose" id="article-prose">${renderedBody}</div>

      ${
        newer || older
          ? `<nav class="post-pager" aria-label="Adjacent articles">
              <div>${newer ? `<span class="pager-label">Newer</span><a href="/post/${encodeURIComponent(newer.slug)}" data-link>${escapeHtml(newer.title)}</a>` : ''}</div>
              <div class="pager-right">${older ? `<span class="pager-label">Older</span><a href="/post/${encodeURIComponent(older.slug)}" data-link>${escapeHtml(older.title)}</a>` : ''}</div>
            </nav>`
          : ''
      }
    </article>
  `;

  // Enhance fenced code blocks with one-click Copy button
  for (const pre of appEl.querySelectorAll('#article-prose pre')) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-code-btn';
    btn.textContent = 'Copy';
    btn.addEventListener('click', async () => {
      const code = pre.querySelector('code')?.textContent || pre.textContent || '';
      try {
        await navigator.clipboard.writeText(code);
        btn.textContent = 'Copied';
        setTimeout(() => (btn.textContent = 'Copy'), 1500);
      } catch {
        btn.textContent = 'Failed';
      }
    });
    pre.appendChild(btn);
  }

  document.getElementById('edit-this-post')?.addEventListener('click', () => {
    navigate('/admin');
    loadPostIntoEditor(post);
  });
}

function renderAbout() {
  document.title = 'About — SPRING.CLOUD.RUN';
  appEl.innerHTML = `
    <article class="article about-view">
      <div class="article__nav">
        <a href="/" class="back-link" data-link>← All Articles</a>
      </div>
      <header class="article__header">
        <h1 class="article__title">About</h1>
      </header>
      <div class="prose">
        <p><strong>SPRING.CLOUD.RUN</strong> is a quiet personal corner on the web by Snow — built for uncluttered reading, unhurried writing, and notes worth keeping.</p>
        <p>Subscribe anytime via the <a href="/feed.xml" target="_blank" rel="noopener noreferrer">RSS feed</a>, or simply drop by whenever the seasons turn.</p>
      </div>
    </article>
  `;
}

function updateLivePreview() {
  const contentEl = document.getElementById('ed-content');
  const titleEl = document.getElementById('ed-title');
  const previewEl = document.getElementById('ed-preview');
  const statsEl = document.getElementById('ed-stats');
  if (!contentEl || !previewEl) return;

  const title = titleEl?.value.trim() || 'Untitled';
  const md = contentEl.value;
  previewEl.innerHTML = `<h1 class="preview-title">${escapeHtml(title)}</h1>${renderMarkdown(md)}`;
  if (statsEl) {
    const mins = estimateReadingMinutes(md);
    statsEl.textContent = `${md.length} chars · ${mins} min read`;
  }
}

function renderAdmin() {
  document.title = 'Write — SPRING.CLOUD.RUN';

  if (!state.authReady) {
    appEl.innerHTML = `<div class="empty-state">Checking session…</div>`;
    return;
  }

  // Not signed in yet
  if (!state.user) {
    const embedded = isEmbeddedPreview();
    const standalone = getStandaloneSignInUrl();
    appEl.innerHTML = `
      <section class="auth-gate">
        <h1 class="auth-gate__title">Writer Studio</h1>
        <p class="auth-gate__desc">Sign in with the owner Google account to draft, edit, or publish articles on spring.cloud.run.</p>
        <div class="auth-gate__actions">
          <button type="button" class="primary-btn" id="google-signin-btn">Sign in with Google</button>
          ${
            embedded || state.authError
              ? `<a href="${escapeHtml(standalone)}" target="_blank" rel="noopener noreferrer" class="subtle-btn">Open in Browser to Sign In</a>`
              : ''
          }
        </div>
        ${
          state.authError
            ? `<p class="auth-error" role="alert">${escapeHtml(state.authError.message)}</p>`
            : ''
        }
      </section>
    `;
    document.getElementById('google-signin-btn')?.addEventListener('click', triggerSignIn);
    return;
  }

  // Signed in with non-owner Google account
  if (!isOwnerUser(state.user)) {
    appEl.innerHTML = `
      <section class="auth-gate">
        <h1 class="auth-gate__title">Read-Only Account</h1>
        <p class="auth-gate__desc">Signed in as <strong>${escapeHtml(state.user.email || 'unknown')}</strong>. Writing and publishing are restricted to the blog owner.</p>
        <div class="auth-gate__actions">
          <button type="button" class="subtle-btn" id="signout-btn">Sign out</button>
          <a href="/" class="text-link" data-link>← Back to articles</a>
        </div>
      </section>
    `;
    document.getElementById('signout-btn')?.addEventListener('click', signOutUser);
    return;
  }

  // Owner authenticated: full minimalist Writer Studio
  const currentEditing = state.editor.editingId
    ? state.adminPosts.find((p) => p.id === state.editor.editingId)
    : null;

  appEl.innerHTML = `
    <section class="studio">
      <div class="studio__bar">
        <div class="studio__left">
          <h1 class="studio__heading">Studio</h1>
          <span class="studio__user">${escapeHtml(state.user.email)}</span>
        </div>
        <div class="studio__actions">
          <button type="button" class="subtle-btn" id="new-post-btn">+ New Post</button>
          <button type="button" class="subtle-btn" id="export-md-btn">Export .md</button>
          <button type="button" class="subtle-btn" id="signout-btn">Sign out</button>
        </div>
      </div>

      <div class="studio__layout">
        <aside class="studio__sidebar" aria-label="All posts and drafts">
          <div class="sidebar-label">Posts (${state.adminPosts.length})</div>
          <div class="studio-list">
            ${
              state.adminPosts.length === 0
                ? `<div class="studio-empty">No posts yet.</div>`
                : state.adminPosts
                    .map(
                      (p) => `
                  <button
                    type="button"
                    class="studio-item ${state.editor.editingId === p.id ? 'is-selected' : ''}"
                    data-edit-id="${escapeHtml(p.id)}"
                  >
                    <span class="studio-item__title">${escapeHtml(p.title)}</span>
                    <span class="studio-item__meta">
                      <span class="status-tag status-tag--${p.status}">${p.status === 'published' ? 'Published' : 'Draft'}</span>
                      <span>${formatDate(p.updatedAt || p.createdAt)}</span>
                    </span>
                  </button>`
                    )
                    .join('')
            }
          </div>
        </aside>

        <form class="editor-pane" id="editor-form" novalidate>
          <div class="editor-fields">
            <input type="text" id="ed-title" class="ed-title" placeholder="Article title…" maxlength="200" autocomplete="off" />
            <div class="editor-meta-grid">
              <label class="ed-field">
                <span>Slug</span>
                <input type="text" id="ed-slug" placeholder="auto-from-title" maxlength="120" autocomplete="off" />
              </label>
              <label class="ed-field">
                <span>Tags (comma separated)</span>
                <input type="text" id="ed-tags" placeholder="Journal, Tech, Notes" maxlength="160" autocomplete="off" />
              </label>
            </div>
            <label class="ed-field">
              <span>Excerpt (optional)</span>
              <input type="text" id="ed-excerpt" placeholder="Short summary for the homepage list…" maxlength="400" autocomplete="off" />
            </label>
          </div>

          <div class="editor-toolbar">
            <div class="md-tools" role="group" aria-label="Markdown formatting">
              <button type="button" data-md="h2">H2</button>
              <button type="button" data-md="bold">B</button>
              <button type="button" data-md="italic">I</button>
              <button type="button" data-md="quote">Quote</button>
              <button type="button" data-md="code">Code</button>
              <button type="button" data-md="link">Link</button>
              <button type="button" data-md="image">Img</button>
            </div>
            <div class="mobile-tabs" role="group" aria-label="Editor view">
              <button type="button" class="tab-btn ${state.editor.mobileTab === 'write' ? 'is-active' : ''}" data-tab="write">Write</button>
              <button type="button" class="tab-btn ${state.editor.mobileTab === 'preview' ? 'is-active' : ''}" data-tab="preview">Preview</button>
            </div>
            <span class="ed-stats" id="ed-stats">0 chars · 1 min read</span>
          </div>

          <div class="editor-split is-tab-${state.editor.mobileTab}">
            <textarea
              id="ed-content"
              class="ed-textarea"
              placeholder="Write in Markdown…"
              maxlength="100000"
            ></textarea>
            <div id="ed-preview" class="ed-preview prose"></div>
          </div>

          <div class="editor-footer">
            <div class="editor-footer__left">
              ${
                state.editor.editingId
                  ? state.editor.confirmDelete
                    ? `<span class="confirm-text">Delete permanently?</span>
                       <button type="button" class="danger-btn" id="confirm-delete-btn">Yes, Delete</button>
                       <button type="button" class="subtle-btn" id="cancel-delete-btn">Cancel</button>`
                    : `<button type="button" class="subtle-btn subtle-btn--danger" id="delete-post-btn">Delete</button>
                       ${currentEditing?.status === 'published' ? `<a href="/post/${encodeURIComponent(currentEditing.slug)}" class="text-link" data-link>View live →</a>` : ''}`
                  : `<span class="ed-hint">Drafts are private to your account.</span>`
              }
            </div>
            <div class="editor-footer__right">
              <button type="button" class="subtle-btn" id="ed-draft-btn">Save Draft</button>
              <button type="submit" class="primary-btn" id="ed-publish-btn">Publish</button>
            </div>
          </div>
        </form>
      </div>
    </section>
  `;

  // Populate fields if editing an existing post
  if (currentEditing) {
    document.getElementById('ed-title').value = currentEditing.title;
    document.getElementById('ed-slug').value = currentEditing.slug;
    document.getElementById('ed-excerpt').value = currentEditing.excerpt;
    document.getElementById('ed-tags').value = (currentEditing.tags || []).join(', ');
    document.getElementById('ed-content').value = currentEditing.content;
  }
  updateLivePreview();

  const formEl = document.getElementById('editor-form');
  const titleEl = document.getElementById('ed-title');
  const slugEl = document.getElementById('ed-slug');
  const contentEl = document.getElementById('ed-content');

  titleEl?.addEventListener('input', () => {
    if (!state.editor.editingId && !slugEl.dataset.touched) {
      slugEl.value = slugify(titleEl.value);
    }
    updateLivePreview();
  });

  slugEl?.addEventListener('input', () => {
    slugEl.dataset.touched = '1';
  });

  contentEl?.addEventListener('input', updateLivePreview);

  // Markdown formatting shortcuts
  for (const btn of appEl.querySelectorAll('[data-md]')) {
    btn.addEventListener('click', () => {
      const start = contentEl.selectionStart;
      const end = contentEl.selectionEnd;
      const selected = contentEl.value.slice(start, end);
      let insert = '';
      switch (btn.dataset.md) {
        case 'h2':
          insert = `\n## ${selected || 'Heading'}\n`;
          break;
        case 'bold':
          insert = `**${selected || 'bold text'}**`;
          break;
        case 'italic':
          insert = `*${selected || 'italic'}*`;
          break;
        case 'quote':
          insert = `\n> ${selected || 'Quote text'}\n`;
          break;
        case 'code':
          insert = `\n\`\`\`js\n${selected || '// code'}\n\`\`\`\n`;
          break;
        case 'link':
          insert = `[${selected || 'link text'}](https://)`;
          break;
        case 'image':
          insert = `![${selected || 'alt text'}](https://)`;
          break;
      }
      contentEl.setRangeText(insert, start, end, 'end');
      contentEl.focus();
      updateLivePreview();
    });
  }

  for (const tabBtn of appEl.querySelectorAll('[data-tab]')) {
    tabBtn.addEventListener('click', () => {
      state.editor.mobileTab = tabBtn.dataset.tab;
      const split = appEl.querySelector('.editor-split');
      split?.classList.remove('is-tab-write', 'is-tab-preview');
      split?.classList.add(`is-tab-${state.editor.mobileTab}`);
      for (const b of appEl.querySelectorAll('[data-tab]')) {
        b.classList.toggle('is-active', b.dataset.tab === state.editor.mobileTab);
      }
    });
  }

  for (const itemBtn of appEl.querySelectorAll('[data-edit-id]')) {
    itemBtn.addEventListener('click', () => {
      const target = state.adminPosts.find((p) => p.id === itemBtn.dataset.editId);
      if (target) loadPostIntoEditor(target);
    });
  }

  document.getElementById('new-post-btn')?.addEventListener('click', () => {
    resetEditor();
    render();
    document.getElementById('ed-title')?.focus();
  });

  document.getElementById('export-md-btn')?.addEventListener('click', exportAllPostsAsMarkdown);
  document.getElementById('signout-btn')?.addEventListener('click', signOutUser);

  formEl?.addEventListener('submit', (e) => {
    e.preventDefault();
    savePostFromForm(formEl, 'published');
  });

  document.getElementById('ed-draft-btn')?.addEventListener('click', () => {
    savePostFromForm(formEl, 'draft');
  });

  document.getElementById('delete-post-btn')?.addEventListener('click', () => {
    state.editor.confirmDelete = true;
    render();
  });
  document.getElementById('cancel-delete-btn')?.addEventListener('click', () => {
    state.editor.confirmDelete = false;
    render();
  });
  document.getElementById('confirm-delete-btn')?.addEventListener('click', deleteEditingPost);
}

function render() {
  syncNavHighlight();
  if (progressBar && state.route.view !== 'post') {
    progressBar.style.transform = 'scaleX(0)';
  }
  if (state.route.view === 'post') {
    renderPost(state.route.slug);
  } else if (state.route.view === 'about') {
    renderAbout();
  } else if (state.route.view === 'admin') {
    renderAdmin();
  } else {
    renderHome();
  }
}

// Boot
initTheme();
state.route = parseRoute();
render();
fetchPublishedPosts();
