const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

export class InvalidTermError extends Error {
  constructor(message = 'That does not appear to be a computer science or technology term.') {
    super(message);
    this.name = 'InvalidTermError';
  }
}

export class OpenAIServiceError extends Error {
  constructor(message = 'AI definition generation is temporarily unavailable. Please try again.') {
    super(message);
    this.name = 'OpenAIServiceError';
  }
}

/**
 * Validate and sanitize the parsed JSON payload returned by OpenAI.
 */
export function validateGeneratedTerm(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new OpenAIServiceError();
  }
  if (payload.isValidCsTerm !== true) {
    throw new InvalidTermError();
  }

  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  const definition = typeof payload.definition === 'string' ? payload.definition.trim() : '';
  if (!name || name.length > 120 || !definition || definition.length > 1000) {
    throw new OpenAIServiceError();
  }

  const seen = new Set([name.toLowerCase()]);
  const aliases = Array.isArray(payload.aliases)
    ? payload.aliases
        .filter((item) => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => {
          if (!item || item.length > 120) return false;
          const key = item.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(0, 10)
    : [];

  return { name, aliases, definition };
}

/**
 * Create a term generator backed by the OpenAI Chat Completions API.
 */
export function createTermGenerator({
  apiKey = process.env.OPENAI_API_KEY,
  model = process.env.OPENAI_MODEL || 'gpt-4o-mini',
  fetchImpl = fetch,
  timeoutMs = 15000,
} = {}) {
  return async function generateTerm(query) {
    if (!apiKey) {
      throw new OpenAIServiceError();
    }

    let response;
    try {
      response = await fetchImpl(OPENAI_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model,
          temperature: 0.2,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: [
                'You are a computer science and software engineering dictionary assistant.',
                'Respond with a single JSON object with keys:',
                '- "isValidCsTerm": boolean (true only if the input is a real computer science, software engineering, networking, security, AI, or hardware term/acronym/buzzword; false for unrelated words, gibberish, or non-tech topics).',
                '- "name": string (canonical term name, 1-120 chars; empty string if invalid).',
                '- "aliases": array of short string aliases or acronyms (empty array if none or invalid).',
                '- "definition": string (concise 1-3 sentence plain-English definition without unnecessary jargon; empty string if invalid).',
                'Do not include URLs or reference links.',
              ].join(' '),
            },
            {
              role: 'user',
              content: `Define this term: ${query}`,
            },
          ],
        }),
      });
    } catch {
      throw new OpenAIServiceError();
    }

    if (!response.ok) {
      throw new OpenAIServiceError();
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new OpenAIServiceError();
    }

    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new OpenAIServiceError();
    }

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new OpenAIServiceError();
    }

    return validateGeneratedTerm(parsed);
  };
}
