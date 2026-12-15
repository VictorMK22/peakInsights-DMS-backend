// ═════════════════════════════════════════════════════════════════
// Same Express app as api/index.ts, deployed as its OWN serverless function
// so it can have a longer time limit than the normal API (see vercel.json).
// Only /api/cron/index-large-documents is rewritten to it — extracting text
// from a big .docx/.xlsx can take minutes, which a normal API request's
// time budget would cut off (both functions are set to 300 s in vercel.json).
// ═════════════════════════════════════════════════════════════════
export { default } from "./index";