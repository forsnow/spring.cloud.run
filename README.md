# SPRING.CLOUD.RUN

A minimalist personal blog built for distraction-free reading and writing across every device.

## Features

- **Editorial Reading Experience**: Clean serif/sans/mono typography, light & dark modes, tag filtering, live search, reading progress bar, copyable code blocks, and RSS feed (`/feed.xml`).
- **Owner-Only Writer Studio (`/admin`)**: Google Sign-In restricted strictly to the blog owner, with split-pane live Markdown preview (tabbed on mobile), drafts & publishing, Markdown toolbar, and one-click `.md` backup export.
- **Persistent Cloud Backend**: Powered by Firestore Enterprise (`spring-blog-db`) with least-privilege security rules and fast server-side public read fallback (`/api/posts`).

## Local Development

```bash
npm install
npm run build
npm start
# Open http://localhost:8080
```
