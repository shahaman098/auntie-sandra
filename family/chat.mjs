import { relatives, familyPrompt } from './personas.mjs';
import { asksForVisual, visualReply } from './visual.mjs';
import { openAI } from './openai.mjs';

// Guarantees Dude.app's Swift parser ([POINT:x,y:label:screenN]$ with no colons in label)
// always succeeds and never speaks raw coordinates aloud.
export function sanitizePointReply(raw) {
  const cleaned = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/\[AGENT[^\]]*\]/gi, '')
    .trim();
  const fullMatch = cleaned.match(/\[POINT:([^\]]+)\]/i);
  if (!fullMatch) return `${cleaned} [POINT:none]`.trim();
  const body = (cleaned.slice(0, fullMatch.index) + ' ' + cleaned.slice(fullMatch.index + fullMatch[0].length))
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,!?])/g, '$1')
    .replace(/([.!?])\./g, '$1')
    .replace(/^[.,!?\s]+/, '')
    .trim();
  const inner = fullMatch[1].trim();
  if (/^none$/i.test(inner)) return `${body} [POINT:none]`.trim();
  const coordMatch = inner.match(/^(\d+)\s*,\s*(\d+)(.*)$/);
  if (!coordMatch) return `${body} [POINT:none]`.trim();
  const x = coordMatch[1];
  const y = coordMatch[2];
  let rest = coordMatch[3].trim();
  let screenPart = '';
  const scrMatch = rest.match(/:?\s*screen\s*(\d+)\s*$/i);
  if (scrMatch) {
    screenPart = `:screen${scrMatch[1]}`;
    rest = rest.slice(0, scrMatch.index).trim();
  }
  const cleanLabel = rest
    .replace(/^:+/, '')
    .replace(/[:\[\]"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 28);
  const labelPart = cleanLabel ? `:${cleanLabel}` : '';
  return `${body} [POINT:${x},${y}${labelPart}${screenPart}]`.trim();
}

export function createFamilyChat(initialMode = 'off') {
  let mode = initialMode;
  return async function familyChat(body) {
    const content = body.messages?.at(-1)?.content ?? '';
    const blocks = typeof content === 'string' ? [{type:'text',text:content}] : content;
    const question = blocks.filter(b=>b.type==='text').at(-1)?.text ?? '';
    const cue = question.toLowerCase().replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim()
      .replace(/^(?:(?:hey|ok|okay)\s+)?(?:mybro|my bro|dude|maya|clicky)\s+/, '')
      .replace(/^(?:please\s+|can you\s+|turn on\s+|switch to\s+|enable\s+|start\s+|activate\s+)/, '')
      .replace(/\s+please$/, '')
      .trim();
    if (/^(?:back to my ?bro|back to dude|family off|leave family mode|exit family mode|stop family mode|normal mode)$/.test(cue)) {
      mode='off'; return 'Family’s gone home. [POINT:none]';
    }
    if (/^(?:family christmas|christmas mode|family mode|auntie sandra lives in your cursor)$/.test(cue)) mode='christmas';
    if (/^(?:boxing day|boxing day mode)$/.test(cue)) mode='boxing';
    const visual = asksForVisual(question);
    if (mode === 'off' && !visual) return null;
    const thisMode = mode;
    const images = blocks.filter(b=>b.type==='image' && b.source?.type==='base64').map(b=>b.source.data);
    if (!images.length) return 'Bring the page into view and ask me again, love. [POINT:none]';
    const explicit = relatives.find(r=>cue.includes(r.name.toLowerCase()));
    const inputs = blocks.flatMap(block => {
      if (block.type === 'text') return [{type:'input_text',text:block.text}];
      if (block.type === 'image' && block.source?.type === 'base64') {
        return [{type:'input_image',image_url:'data:' + block.source.media_type + ';base64,' + block.source.data,detail:'high'}];
      }
      return [];
    });
    if (visual) {
      try {
        return await visualReply(inputs, explicit?.name || (mode === 'off' ? 'a helpful tutor' : 'Auntie Sandra'));
      } catch (error) {
        console.error('[family] Visual explanation failed:', error.message);
        return 'I couldn’t generate the visual explanation. Please try again. [POINT:none]';
      }
    }
    let answer = '';
    try {
      const response = await openAI('responses', {
        model:process.env.FAMILY_MODEL || 'gpt-4.1-mini', store:false,
        instructions:familyPrompt(thisMode,explicit), input:[{role:'user',content:inputs}], max_output_tokens:200
      });
      const result = await response.json();
      answer = (result.output || []).flatMap(item => item.content || [])
        .filter(item => item.type === 'output_text').map(item => item.text).join('').trim();
    } catch (error) {
      console.error('[family] OpenAI vision failed:', error.message);
      const fallbackWho = explicit?.name || 'Auntie Sandra';
      return `${fallbackWho} here — the Wi-Fi just blinked, love, ask me again in a second! [POINT:none]`;
    }
    if (!answer) return `${explicit?.name || 'Auntie Sandra'} here — bring the page a bit closer, love. [POINT:none]`;
    const sanitized = sanitizePointReply(answer);
    return sanitized.replace(/\[POINT:(-?\d+),(-?\d+)(?::([^:\]]+))?(?::screen(\d+))?\]/gi, (_, x, y, label, screen) => {
      const number = images.length === 1 ? 1 : Number(screen);
      if (number < 1 || number > images.length || !Number.isInteger(number) || +x < 0 || +y < 0) return '[POINT:none]';
      return `[POINT:${x},${y}${label ? ':' + label : ''}:screen${number}]`;
    });
  };
}

export function sendFamilyReply(body,res,reply) {
  if (body.stream === false) {
    res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({type:'message',role:'assistant',content:[{type:'text',text:reply}]})); return;
  }
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  res.end('data: '+JSON.stringify({type:'content_block_delta',index:0,delta:{type:'text_delta',text:reply}})+'\n\ndata: {"type":"message_stop"}\n\ndata: [DONE]\n\n');
}
