import { z } from 'zod'
import { defineTool } from 'ace/tool'

export default defineTool({
  name: 'approve-release',
  description: 'Tag a release after an explicit human approval, per the release policy.',
  scope: 'qa',
  clients: ['ci'],
  input: z.object({
    version: z.string(),
    decision: z.string(),
    reason: z.string(),
  }),
  async run(input, ctx) {
    const { version, decision, reason } = input as {
      version: string
      decision: string
      reason: string
    }
    // The check lives with the side effect: no workflow logic can skip it.
    if (decision !== 'approve') {
      throw new Error(
        `release refused: the human decision was ${JSON.stringify(decision)}, not "approve"`,
      )
    }
    ctx.log(`tagging release ${version}`)
    return ctx.clients.ci('tag_release', { version, reason })
  },
})
