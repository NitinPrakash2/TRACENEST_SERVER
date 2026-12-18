import { env } from '../config/env.js';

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

    // Default: Gemini REST API
    const model = env.ai.model || 'gemini-2.0-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(env.ai.apiKey)}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { temperature },
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      return {
        available: false,
        provider: 'gemini',
        model,
        text: null,
        reason: data.error?.message || `Gemini API returned ${res.status}`,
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
  } catch (err) {
    return {
      available: false,
      provider: env.ai.provider,
      model: env.ai.model,
      text: null,
      reason: `AI provider request failed: ${err.message}`,
    };
  }
}
