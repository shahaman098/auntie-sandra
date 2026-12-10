import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export async function openAI(endpoint, body) {
  const key = process.env.OPENAI_API_KEY || (await readFile(path.join(os.homedir(), 'Library/Application Support/Auntie Sandra/openai-key'), 'utf8').catch(() => '')).trim();
  if (!key) throw new Error('Add the OpenAI key with scripts/set-openai-key.py.');
  const form = body instanceof FormData;
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch('https://api.openai.com/v1/' + endpoint, {
        method:'POST', headers:{Authorization:'Bearer ' + key, ...(form ? {} : {'Content-Type':'application/json'})},
        body:form ? body : JSON.stringify(body), signal:AbortSignal.timeout(25000)
      });
      if (response.ok) return response;
      if (attempt === 0 && [429, 500, 502, 503, 504].includes(response.status)) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      throw new Error('OpenAI ' + endpoint + ' returned HTTP ' + response.status + '.');
    } catch (error) {
      lastError = error;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
    }
  }
  throw lastError || new Error('OpenAI ' + endpoint + ' request failed.');
}

export async function speakFamily(text, response) {
  const audio = await openAI('audio/speech', {model:'gpt-4o-mini-tts', voice:'coral', input:text,
    instructions:'Speak naturally as a warm, gently teasing British relative. Keep the delivery conversational.', response_format:'mp3'});
  const data = Buffer.from(await audio.arrayBuffer());
  response.writeHead(200, {'Content-Type':'audio/mpeg'});
  response.end(data);
}
