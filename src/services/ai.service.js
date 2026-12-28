import { env } from '../config/env.js';
import { createCircuitBreaker } from '../utils/circuitBreaker.js';

// Fail fast for 30s after 3 consecutive upstream AI provider failures
const aiBreaker = createCircuitBreaker('ai_provider', {
  failureThreshold: 3,
  resetTimeoutMs: 30_000,
});

export function isAIConfigured() {
  return Boolean(env.ai.apiKey);
}

export async function generateGroundedCompletion({ systemPrompt, userPrompt, temperature = 0.2 }) {
  if (!isAIConfigured()) {
    return {
      available: false,
      provider: env.ai.provider,
      model: env.ai.model,
      text: null,
      reason: 'AI_API_KEY is not configured in .env. Returning deterministic repository facts only.',
    };
  }

  try {
    return await aiBreaker.execute(async () => {
      if (env.ai.provider === 'openai') {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.ai.apiKey}`,
        },
        body: JSON.stringify({
          model: env.ai.model || 'gpt-4o-mini',
          temperature,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        return {
          available: false,
          provider: 'openai',
          model: env.ai.model,
          text: null,
          reason: data.error?.message || `OpenAI API returned ${res.status}`,
        };
      }

      return {
        available: true,
        provider: 'openai',
        model: data.model || env.ai.model,
        text: data.choices?.[0]?.message?.content || '',
      };
    }

    // Default: Gemini REST API with 12s per-model timeout and fast fallback chain
    const primaryModel = env.ai.model || 'gemini-2.5-flash';
    const candidateModels = [...new Set([primaryModel, 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.8-flash'])];
    let lastReason = 'Unknown Gemini API error';

    for (const model of candidateModels) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(env.ai.apiKey)}`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      let res;
      let data;

      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
            generationConfig: { temperature },
          }),
          signal: controller.signal,
        });
        data = await res.json();
      } catch (err) {
        lastReason = err.name === 'AbortError' ? `${model} timed out after 12s` : err.message;
        clearTimeout(timer);
        continue;
      } finally {
        clearTimeout(timer);
      }

      if (!res.ok) {
        lastReason = data.error?.message || `Gemini API returned ${res.status}`;
        if (res.status === 503 || res.status === 429 || res.status === 404 || /high demand|unavailable/i.test(lastReason)) {
          continue;
        }
        return {
          available: false,
          provider: 'gemini',
          model,
          text: null,
          reason: lastReason,
        };
      }

      const text =
        data.candidates?.[0]?.content?.parts
          ?.map((p) => p.text)
          .filter(Boolean)
          .join('\n') || '';

      return {
        available: true,
        provider: 'gemini',
        model,
        text,
      };
    }

      throw new Error(lastReason);
    });
  } catch (err) {
    return {
      available: false,
      provider: env.ai.provider,
      model: env.ai.model,
      text: null,
      reason: err?.code === 'CIRCUIT_OPEN' ? err.message : `AI provider request failed: ${err.message}`,
    };
  }
}
