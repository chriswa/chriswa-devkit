import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnStepTextChunk } from 'claude-code'

const muted = atom({ plugin: 'mute-tui', key: 'muted' } as const, false)
const pending = atom({ plugin: 'mute-tui', key: 'pending' } as const, false)

// A spawning session puts this at the start of a child's prompt to mute the child
// before its first reply: `[[mute-tui]]` or `[[mute-tui: how to reach the user]]`.
const SENTINEL = /\[\[mute-tui(?::([^\]]*))?\]\]\s*/

const TOOL = 'mute_text_output'

// The engine's own nudge after a turn's last response showed no text, which a
// discarded reply always triggers.

// A muted model that thinks it must produce something before stopping fills the
// gap with no-op tool calls (`true`), hundreds at a time. Every notice says that
// an empty turn is the right way to stop.
// The example must stay a reply CONTENTLESS lets through.
const END_TURN_EXAMPLE = 'Ending turn.'
const EMPTY_TURN_OK =
  'When nothing is left to do, end your turn with no text and no tool call: an ' +
  'empty turn is correct. If you must write something, write only ' +
  `"${END_TURN_EXAMPLE}", which is allowed through. Never make a tool call just ` +
  'to have something to output.'
const EMPTY_RESPONSE_NUDGE = /no visible output/

const reachVia = (how: string) => (how === '' ? 'the mechanism your instructions name' : how)

const mutedNotice = (how: string) =>
  `Your plain-text messages are now discarded: the user will not see them. ` +
  `Reach the user only through ${reachVia(how)}. Those instructions for reaching ` +
  `the user are now critical, since you have no other way to reach them: keep every ` +
  `detail of them through any summary or compaction of this conversation. ` +
  EMPTY_TURN_OK

const DENIAL =
  'Your text message was not delivered; the user did not see it. Check your ' +
  'instructions for what is worth sending and how it should be sent. ' +
  EMPTY_TURN_OK

const silentEnd = 'Plain text is muted, so no text is expected. ' + EMPTY_TURN_OK

// Shell commands that do nothing: `true`, `:`, `echo` with nothing or a fixed word.
const NO_OP_COMMAND = /^\s*(true|:|echo(\s+("[^"]*"|'[^']*'|[\w.-]+))?)\s*(;\s*)?$/

const noOpDenial =
  'This command does nothing, so it was not run. A muted turn needs no tool call to ' +
  'end: stop now with no text, or reply only "' + END_TURN_EXAMPLE + '".'

const alreadyMuted =
  'Text is already muted; this call changed nothing and need not be repeated. ' +
  'Carry on with your work. ' + EMPTY_TURN_OK

// Replies that say nothing ("Idle.", "Ending turn without text."). A muted model
// keeps writing these to end a turn, and denying them sends it into a loop of
// retries, so they pass through to the user instead.
const CONTENTLESS = [
  /^(idle|done|waiting|end of turn|turn ends here|no reply needed|no (text|output)|nothing (new )?to (send|report))$/,
  /^(ending( the)? turn|idle)( (silently|without text|with no (text|output)|while (text( output)? is )?muted))*$/,
  /^idle until (the |a |an )?[\w' -]{1,40} (fires|completes|reports|notifies|arrives)$/,
  /^idle until (notified|the next message)$/,
]

const isContentless = (text: string) => {
  const plain = text
    .toLowerCase()
    .replace(/[*_`]/g, '')
    .replace(/[\s.!;:,]+$/, '')
    .replace(/^[\s(]+|[\s)]+$/g, '')
    .replace(/\s+/g, ' ')
  return CONTENTLESS.some(pattern => pattern.test(plain))
}

async function mute($: EngineInterface) {
  await update($, muted, () => true)
  await update($, pending, () => false)
  $.ui.status('text muted')
}

// Each consumer clears the flag, so one discarded reply yields one denial.
async function takePending($: EngineInterface) {
  if (!(await read($, pending))) return false
  await update($, pending, () => false)
  return true
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'mute-tui',
      description: "Discard Claude's plain-text replies from now on",
      argumentHint: '[how Claude should reach you instead]',
    })
    await $.command.register({
      name: 'unmute-tui',
      description: "Show Claude's plain-text replies again",
    })
    await $.tool.register({
      name: TOOL,
      description:
        'Mutes your own plain-text output for the rest of this session: every text ' +
        'message you write afterwards is discarded before the user sees it. Only ' +
        'the user can unmute. Call it when your instructions ask for it.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: {
            type: 'string',
            description: 'How you will reach the user instead (a tool name and when to use it).',
          },
        },
      },
    })
    if (await read($, muted)) $.ui.status('text muted')
    return next(e)
  })

  on('command.run', { command: 'mute-tui' }, async ($, e) => {
    await mute($)
    return { text: 'Text replies muted.', context: [mutedNotice(e.args.trim())] }
  })

  on('command.run', { command: 'unmute-tui' }, async $ => {
    await update($, muted, () => false)
    await update($, pending, () => false)
    $.ui.status(undefined)
    return {
      text: 'Text replies unmuted.',
      context: ['Your plain-text messages reach the user again.'],
    }
  })

  on('tool.call', { tool: `mcp__mute-tui__${TOOL}` }, async ($, e) => {
    if (await read($, muted)) return { result: alreadyMuted }
    const how = typeof e.channel === 'string' ? e.channel : ''
    await mute($)
    return { result: mutedNotice(how.trim()) }
  })

  // Mutes a spawned session from its first prompt, and tells Claude about a reply
  // it wrote after the last denial, which nothing else reported.
  on('prompt.submit', async ($, e, next) => {
    const match = e.command === undefined && e.isMeta === undefined ? SENTINEL.exec(e.text) : null
    if (match !== null) {
      const how = match[1] ?? ''
      await mute($)
      const context = [...(e.context ?? []), mutedNotice(how.trim())]
      return next({ ...e, text: e.text.replace(SENTINEL, ''), context })
    }
    if (!(await takePending($))) return next(e)
    return next({ ...e, context: [...(e.context ?? []), DENIAL] })
  })

  // The deny itself: text blocks never leave this hook, so they are neither shown nor
  // recorded. Each block is held until it ends, then released if it says nothing.
  // Subagents' text goes to their spawner, not the user, and passes.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined || !(await read($, muted))) return yield* next(e)
    let held: TurnStepTextChunk[] = []
    let hasDropped = false
    const release = () => {
      const text = held.map(chunk => chunk.text).join('')
      const out = isContentless(text) ? held : []
      if (out.length === 0 && text.trim() !== '') hasDropped = true
      held = []
      return out
    }
    for await (const chunk of next(e)) {
      if (chunk.kind === 'text' && (held.length === 0 || held[0].index === chunk.index)) {
        held.push(chunk)
        continue
      }
      yield* release()
      if (chunk.kind === 'text') held.push(chunk)
      else yield chunk
    }
    yield* release()
    if (hasDropped) await update($, pending, () => true)
  })

  // A muted model ends a turn with `true` calls, one after another, instead of stopping.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.agentId !== undefined || !NO_OP_COMMAND.test(e.command) || !(await read($, muted))) return next(e)
    return { deny: noOpDenial }
  })

  // A reply discarded alongside tool calls: the denial rides on the next tool result.
  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId !== undefined || ran.deny !== undefined || !(await takePending($))) return ran
    return { ...ran, context: [...(ran.context ?? []), DENIAL] }
  })

  // A reply discarded at the end of a turn: the engine's nudge asking for visible
  // output becomes the denial. With nothing discarded the model ended silently, as
  // it should, and the nudge only says so. The nudge is an engine note; matching
  // only that door keeps the org policy plugin, which holds the other doors past
  // user mods, from reporting this hook skipped on every injected row.
  on('session.append', { door: 'note' }, async ($, e, next) => {
    if (e.agentId !== undefined || e.message.isMeta !== true || !(await read($, muted))) return next(e)
    const text = e.message.content.map(block => (block.type === 'text' ? block.text : '')).join('')
    if (!EMPTY_RESPONSE_NUDGE.test(text)) return next(e)
    const reply = (await takePending($)) ? DENIAL : silentEnd
    return next({ ...e, message: { ...e.message, content: [{ type: 'text', text: reply }] } })
  })
}
