import express from 'express';
import { InvalidTermError, createTermGenerator } from './openai.js';

function isValidQuery(q) {
  return (
    typeof q === 'string' &&
    Boolean(q.trim()) &&
    q.trim().length <= 120 &&
    !/[\u0000-\u001f\u007f]/u.test(q)
  );
}

function createRateLimiter({ windowMs = 60_000, maxRequests = 10 } = {}) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((ts) => now - ts < windowMs);
    if (recent.length >= maxRequests) {
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.set(key, recent);
    return true;
  };
}

export function createApp(repository, options = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  const generateTerm = options.generateTerm || createTermGenerator();
  const allowRequest = createRateLimiter(options.rateLimit);

  app.get('/api/terms', async (req, res) => {
    const { q, suggest, page: pageInput } = req.query;
    if (!isValidQuery(q)) {
      return res.status(400).json({ error: 'Enter a search term between 1 and 120 characters.' });
    }
    const page = pageInput === undefined ? 1 : Number(pageInput);
    if (
      typeof pageInput === 'object' ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 10000 ||
      (pageInput !== undefined && !/^[1-9]\d*$/.test(pageInput))
    ) {
      return res.status(400).json({ error: 'Enter a valid page number.' });
    }
    try {
      const limit = suggest === 'true' ? 10 : 50;
      const terms = await repository.search(q.trim(), limit + 1, (page - 1) * limit);
      res.json({ terms: terms.slice(0, limit), hasMore: terms.length > limit, page });
    } catch {
      res.status(503).json({ error: 'Search is temporarily unavailable. Please try again.' });
    }
  });

  app.post('/api/terms/generate', async (req, res) => {
    const query = req.body?.query;
    if (!isValidQuery(query)) {
      return res.status(400).json({ error: 'Enter a search term between 1 and 120 characters.' });
    }
    if (!allowRequest(req.ip || 'unknown')) {
      return res
        .status(429)
        .json({ error: 'Too many generation requests. Please wait a moment and try again.' });
    }
    const trimmed = query.trim();
    try {
      const existingByQuery = await repository.findExact(trimmed);
      if (existingByQuery) {
        return res.json({ term: existingByQuery, created: false });
      }
      const generated = await generateTerm(trimmed);
      const existingByName = await repository.findExact(generated.name);
      if (existingByName) {
        return res.json({ term: existingByName, created: false });
      }
      const { term, created } = await repository.createGenerated(generated);
      res.status(created ? 201 : 200).json({ term, created });
    } catch (error) {
      if (error instanceof InvalidTermError) {
        return res.status(422).json({ error: error.message });
      }
      res
        .status(503)
        .json({ error: 'AI definition generation is temporarily unavailable. Please try again.' });
    }
  });

  app.get('/api/terms/:id', async (req, res) => {
    try {
      const term = await repository.findById(req.params.id);
      if (!term) return res.status(404).json({ error: 'Term not found.' });
      res.json({ term });
    } catch {
      res.status(503).json({ error: 'Definition is temporarily unavailable. Please try again.' });
    }
  });

  return app;
}
