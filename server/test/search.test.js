import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { createApp } from '../app.js';
import { InvalidTermError, OpenAIServiceError, createTermGenerator } from '../openai.js';
import { createTermRepository, initializeTerms } from '../terms.js';

let mongo, client, collection, server, base;
before(async () => {
  mongo = await MongoMemoryServer.create();
  client = await new MongoClient(mongo.getUri()).connect();
  collection = client.db('test').collection('terms');
  await initializeTerms(collection);
  await collection.insertMany([
    {
      name: 'Application Programming Interface',
      aliases: ['API'],
      definition: 'A software interface.',
      searchKey: 'application programming interface',
      searchPrefixes: ['a', 'ap', 'api', 'application programming'],
    },
    {
      name: 'Artificial Intelligence',
      aliases: ['AI'],
      definition: 'Learning and reasoning.',
      searchKey: 'artificial intelligence',
      searchPrefixes: ['a', 'ai', 'artificial'],
    },
  ]);
  server = createApp(createTermRepository(collection)).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await client?.close();
  await mongo?.stop();
});

async function search(query, suffix = '') {
  const response = await fetch(`${base}/api/terms?q=${encodeURIComponent(query)}${suffix}`);
  return { status: response.status, ...(await response.json()) };
}

test('matches names and aliases regardless of case and surrounding whitespace', async () => {
  for (const query of [' APPLICATION PROGRAMMING ', 'aPi', ' API ']) {
    const result = await search(query);
    assert.equal(result.status, 200);
    assert.equal(result.terms[0].name, 'Application Programming Interface');
    assert.equal(result.terms.length, 1);
  }
});

test('autocomplete returns matching prefixes and no duplicate terms', async () => {
  const result = await search('a', '&suggest=true');
  assert.deepEqual(
    result.terms.map((term) => term.name),
    ['Application Programming Interface', 'Artificial Intelligence'],
  );
});

test('treats regex characters as literal input', async () => {
  assert.deepEqual((await search('.*')).terms, []);
});

test('returns an empty result for unknown terms', async () => {
  assert.deepEqual((await search('missing-term')).terms, []);
});

test('rejects blank, oversized, control-character and non-string queries', async () => {
  for (const query of ['', '   ', 'a'.repeat(121), 'api\n'])
    assert.equal((await search(query)).status, 400);
  for (const query of ['', '?q=a&q=b', '?q[$ne]=']) {
    assert.equal((await fetch(`${base}/api/terms${query}`)).status, 400);
  }
});

test('enforces unique normalized names', async () => {
  await assert.rejects(collection.insertOne({ searchKey: 'application programming interface' }), {
    code: 11000,
  });
});

test('limits suggestions and results and signals additional matches', async () => {
  await collection.insertMany(
    Array.from({ length: 55 }, (_, i) => ({
      name: `Test ${i}`,
      aliases: [],
      definition: 'Test entry',
      searchKey: `test ${i}`,
      searchPrefixes: ['test'],
    })),
  );
  const suggestions = await search('test', '&suggest=true');
  assert.equal(suggestions.terms.length, 10);
  assert.equal(suggestions.hasMore, true);
  const secondPage = await search('test', '&suggest=true&page=2');
  assert.equal(secondPage.terms.length, 10);
  assert.equal(secondPage.page, 2);
  assert.equal(secondPage.hasMore, true);
  assert.equal(
    secondPage.terms.some((term) => suggestions.terms.some((first) => first._id === term._id)),
    false,
  );
  const lastPage = await search('test', '&suggest=true&page=6');
  assert.equal(lastPage.terms.length, 5);
  assert.equal(lastPage.hasMore, false);
  for (const page of ['0', '-1', '1.5', '1e2', '10001', 'abc']) {
    assert.equal((await search('test', `&suggest=true&page=${page}`)).status, 400);
  }

  const results = await search('test');
  assert.equal(results.terms.length, 50);
  assert.equal(results.hasMore, true);
});

test('returns a retryable service error without exposing internal details', async () => {
  const failingServer = createApp({
    search() {
      throw new Error('private details');
    },
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => failingServer.once('listening', resolve));
  try {
    const response = await fetch(
      `http://127.0.0.1:${failingServer.address().port}/api/terms?q=api`,
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: 'Search is temporarily unavailable. Please try again.',
    });
  } finally {
    await new Promise((resolve) => failingServer.close(resolve));
  }
});

test('loads one definition by ID and rejects unknown or invalid IDs', async () => {
  const { terms } = await search('api');
  const response = await fetch(`${base}/api/terms/${terms[0]._id}`);
  assert.equal(response.status, 200);
  const { term } = await response.json();
  assert.equal(term.name, 'Application Programming Interface');
  assert.ok(term.definition);
  for (const id of ['invalid', '000000000000000000000000']) {
    assert.equal((await fetch(`${base}/api/terms/${id}`)).status, 404);
  }
});

test('term details resolve related IDs and filter unsafe references', async () => {
  const source = await collection.findOne({ searchKey: 'application programming interface' });
  const related = await collection.findOne({ searchKey: 'artificial intelligence' });
  await collection.updateOne(
    { _id: source._id },
    {
      $set: {
        relatedTerms: [related._id, related._id, source._id, 'bad', '000000000000000000000000'],
        references: [
          { title: 'Documentation', url: 'https://example.com/docs' },
          { url: 'javascript:alert(1)' },
          null,
          { url: '/relative' },
        ],
        origin: 'ai-generated',
      },
    },
  );
  const { term } = await (
    await fetch(`${base}/api/terms/${String(source._id).toUpperCase()}`)
  ).json();
  assert.deepEqual(term.relatedTerms, [{ _id: String(related._id), name: related.name }]);
  assert.deepEqual(term.references, [{ title: 'Documentation', url: 'https://example.com/docs' }]);
  assert.equal(term.origin, 'ai-generated');
  assert.equal(term.searchPrefixes, undefined);
  const legacy = await (await fetch(`${base}/api/terms/${related._id}`)).json();
  assert.deepEqual(legacy.term.relatedTerms, []);
  assert.deepEqual(legacy.term.references, []);
});

test('POST /api/terms/generate saves new CS terms, avoids duplicates, and enforces validation', async () => {
  let calls = 0;
  const aiApp = createApp(createTermRepository(collection), {
    rateLimit: { maxRequests: 3, windowMs: 60_000 },
    async generateTerm(query) {
      calls++;
      if (query === 'banana') throw new InvalidTermError();
      return {
        name: 'Kubernetes',
        aliases: ['K8s'],
        definition: 'An open-source container orchestration system.',
      };
    },
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => aiApp.once('listening', resolve));
  const aiBase = `http://127.0.0.1:${aiApp.address().port}`;
  try {
    // Rejects invalid input
    const bad = await fetch(`${aiBase}/api/terms/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '   ' }),
    });
    assert.equal(bad.status, 400);

    // Returns existing term without calling OpenAI
    const existing = await fetch(`${aiBase}/api/terms/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'api' }),
    });
    assert.equal(existing.status, 200);
    assert.equal((await existing.json()).created, false);
    assert.equal(calls, 0);

    // Generates and saves a missing CS term
    const created = await fetch(`${aiBase}/api/terms/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'k8s' }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    assert.equal(createdBody.created, true);
    assert.equal(createdBody.term.name, 'Kubernetes');
    assert.equal(createdBody.term.origin, 'ai-generated');
    assert.deepEqual(createdBody.term.references, []);
    assert.equal(calls, 1);

    // Newly generated term is immediately searchable by prefix
    const found = await (await fetch(`${aiBase}/api/terms?q=k8`)).json();
    assert.equal(found.terms[0].name, 'Kubernetes');

    // Rejects unrelated non-CS term
    const unrelated = await fetch(`${aiBase}/api/terms/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'banana' }),
    });
    assert.equal(unrelated.status, 422);

    // Enforces rate limit after maxRequests
    const limited = await fetch(`${aiBase}/api/terms/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'k8s' }),
    });
    assert.equal(limited.status, 429);
  } finally {
    await new Promise((resolve) => aiApp.close(resolve));
  }
});

test('createTermGenerator validates API key, OpenAI responses, and error cases', async () => {
  const unconfigured = createTermGenerator({ apiKey: '' });
  await assert.rejects(() => unconfigured('Docker'), OpenAIServiceError);

  const validGen = createTermGenerator({
    apiKey: 'test-key',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                isValidCsTerm: true,
                name: 'Docker',
                aliases: ['Docker Engine', 'docker'],
                definition: 'A platform for packaging and running applications in containers.',
              }),
            },
          },
        ],
      }),
    }),
  });
  const result = await validGen('docker');
  assert.equal(result.name, 'Docker');
  assert.deepEqual(result.aliases, ['Docker Engine']);

  const invalidGen = createTermGenerator({
    apiKey: 'test-key',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({ isValidCsTerm: false }) } }],
      }),
    }),
  });
  await assert.rejects(() => invalidGen('pizza'), InvalidTermError);

  const failingGen = createTermGenerator({
    apiKey: 'test-key',
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  await assert.rejects(() => failingGen('Docker'), OpenAIServiceError);
});
