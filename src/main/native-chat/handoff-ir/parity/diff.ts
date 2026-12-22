import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { verifyAttachmentOnDisk } from '../attachments'
import { extractSentinels, type CanonicalHandoffIr, type CanonicalToolCall, type KnownDelta } from '../canonical-ir'

export type ParityGateResult = {
  gate: string
  passed: boolean
  detail: string
}

export type ParityDiffReport = {
  passed: boolean
  targetFormat: string
  turnCoverage: number
  sourceTurns: number
  targetTurns: number
  sentinelRecall: number
  sourceSentinels: string[]
  missingSentinels: string[]
  userTextMatchRate: number
  assistantTextMatchRate: number
  toolMatchRate: number
  toolInputShaMatchRate: number
  toolOutputShaMatchRate: number
  toolPayloadShaMatches: number
  sourceTools: number
  targetTools: number
  attachmentIntegrityRate: number
  sourceVerifiedAttachments: number
  targetVerifiedAttachments: number
  knownDeltas: KnownDelta[]
  silentDropCount: number
  silentDrops: string[]
  gates: ParityGateResult[]
}

function sha256Utf8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function resolveFullToolOutput(tool: CanonicalToolCall): string {
  if (tool.spillPath && existsSync(tool.spillPath)) {
    return readFileSync(tool.spillPath, 'utf8')
  }
  return tool.output
}

function normalizeText(value: string): string {
  return value.replace(/\r\n/g, '\n').trim()
}

function computeSimilarity(a: string, b: string): number {
  const na = normalizeText(a)
  const nb = normalizeText(b)
  if (na === nb) {
    return 1
  }
  if (na.length === 0 && nb.length === 0) {
    return 1
  }
  if (na.length === 0 || nb.length === 0) {
    return 0
  }
  const shorter = na.length <= nb.length ? na : nb
  const longer = na.length > nb.length ? na : nb
  let matched = 0
  const window = Math.min(shorter.length, longer.length)
  for (let i = 0; i < window; i += 1) {
    if (shorter[i] === longer[i]) {
      matched += 1
    }
  }
  return matched / longer.length
}

function collectAllText(ir: CanonicalHandoffIr): string {
  const parts: string[] = []
  for (const turn of ir.turns) {
    parts.push(turn.text)
    if (turn.reasoning) {
      parts.push(turn.reasoning)
    }
    for (const tool of turn.toolCalls) {
      parts.push(tool.input, tool.output)
    }
  }
  return parts.join('\n')
}

export function diffCanonicalIr(
  source: CanonicalHandoffIr,
  target: CanonicalHandoffIr
): ParityDiffReport {
  const silentDrops: string[] = []

  // Gate 1: Turn coverage
  const sourceTurns = source.turns.length
  const targetTurns = target.turns.length
  const turnCoverage = sourceTurns === 0 ? 1 : targetTurns / sourceTurns
  if (targetTurns !== sourceTurns) {
    silentDrops.push(`turn_count_mismatch: source=${sourceTurns} target=${targetTurns}`)
  }

  // Gate 2: Sentinel recall
  const sourceSentinels = extractSentinels(collectAllText(source))
  const targetBlob = collectAllText(target)
  const missingSentinels = sourceSentinels.filter((s) => !targetBlob.includes(s))
  const sentinelRecall =
    sourceSentinels.length === 0
      ? 1
      : (sourceSentinels.length - missingSentinels.length) / sourceSentinels.length
  for (const miss of missingSentinels) {
    silentDrops.push(`missing_sentinel:${miss}`)
  }

  // Gate 3: Text fidelity (user exact = 100%, assistant >= 99%)
  let userTotal = 0
  let userMatched = 0
  let assistantTotal = 0
  let assistantScoreSum = 0

  const pairedCount = Math.min(sourceTurns, targetTurns)
  for (let i = 0; i < pairedCount; i += 1) {
    const s = source.turns[i]
    const t = target.turns[i]
    if (s.role !== t.role) {
      silentDrops.push(`role_mismatch_turn_${i}: source=${s.role} target=${t.role}`)
      continue
    }
    if (s.role === 'user') {
      userTotal += 1
      if (normalizeText(s.text) === normalizeText(t.text)) {
        userMatched += 1
      } else {
        silentDrops.push(`user_text_mismatch_turn_${i}`)
      }
    } else {
      assistantTotal += 1
      const sim = computeSimilarity(s.text, t.text)
      assistantScoreSum += sim
      if (sim < 0.99) {
        silentDrops.push(`assistant_text_low_similarity_turn_${i}:${sim.toFixed(4)}`)
      }
    }
  }
  // Unpaired source turns count as 0 for text match rates.
  for (let i = pairedCount; i < sourceTurns; i += 1) {
    if (source.turns[i].role === 'user') {
      userTotal += 1
    } else {
      assistantTotal += 1
    }
  }
  const userTextMatchRate = userTotal === 0 ? 1 : userMatched / userTotal
  const assistantTextMatchRate = assistantTotal === 0 ? 1 : assistantScoreSum / assistantTotal

  // Gate 4: Tool count / order / name / isError match + full input/output SHA-256 parity
  const sTools = source.turns.flatMap((turn) => turn.toolCalls)
  const tTools = target.turns.flatMap((turn) => turn.toolCalls)
  let toolMatched = 0
  let toolInputShaMatched = 0
  let toolOutputShaMatched = 0
  let toolPayloadShaMatches = 0
  for (let i = 0; i < sTools.length; i += 1) {
    const sTool = sTools[i]
    const tTool = tTools[i]
    if (tTool && sTool.name === tTool.name && sTool.isError === tTool.isError) {
      toolMatched += 1
    } else {
      silentDrops.push(
        `tool_mismatch_${i}: expected(${sTool.name}, err=${sTool.isError}) got(${tTool?.name ?? 'MISSING'}, err=${tTool?.isError ?? 'MISSING'})`
      )
    }
    if (!tTool) {
      silentDrops.push(`tool_payload_missing_${i}:${sTool.name}`)
      continue
    }
    const sInHash = sha256Utf8(sTool.input)
    const tInHash = sha256Utf8(tTool.input)
    const sOutFull = resolveFullToolOutput(sTool)
    const tOutFull = resolveFullToolOutput(tTool)
    const sOutHash = sha256Utf8(sOutFull)
    const tOutHash = sha256Utf8(tOutFull)
    const inOk = sInHash === tInHash
    const outOk = sOutHash === tOutHash
    if (inOk) {
      toolInputShaMatched += 1
    } else {
      silentDrops.push(
        `tool_input_sha_mismatch_${i}:${sTool.name}:expected=${sInHash.slice(0, 12)},got=${tInHash.slice(0, 12)}`
      )
    }
    if (outOk) {
      toolOutputShaMatched += 1
    } else {
      silentDrops.push(
        `tool_output_sha_mismatch_${i}:${sTool.name}:expected=${sOutHash.slice(0, 12)},got=${tOutHash.slice(0, 12)}`
      )
    }
    if (inOk && outOk) {
      toolPayloadShaMatches += 1
    }
  }
  const toolMatchRate = sTools.length === 0 ? 1 : toolMatched / sTools.length
  const toolInputShaMatchRate = sTools.length === 0 ? 1 : toolInputShaMatched / sTools.length
  const toolOutputShaMatchRate = sTools.length === 0 ? 1 : toolOutputShaMatched / sTools.length

  // Gate 5: Attachment disk existence + SHA-256 verification
  const sVerifiedAtts = source.turns.flatMap((t) =>
    t.attachments.filter((a) => a.exists && a.absPath && a.sha256)
  )
  const tAtts = target.turns.flatMap((t) => t.attachments)
  let attVerified = 0
  for (const sAtt of sVerifiedAtts) {
    const match = tAtts.find(
      (cand) =>
        cand.exists &&
        cand.absPath === sAtt.absPath &&
        cand.sha256 === sAtt.sha256 &&
        verifyAttachmentOnDisk(cand.absPath, cand.sha256)
    )
    if (match) {
      attVerified += 1
    } else {
      silentDrops.push(`attachment_missing_or_unverified:${sAtt.label}`)
    }
  }
  const hasOmittedImagePlaceholder = targetBlob.includes('image omitted')
  if (hasOmittedImagePlaceholder && sVerifiedAtts.length > 0) {
    silentDrops.push('unverified_image_omitted_placeholder')
  }
  const attachmentIntegrityRate =
    sVerifiedAtts.length === 0 ? 1 : attVerified / sVerifiedAtts.length

  // Check reasoning drop is declared if source had reasoning and target lost it.
  const sourceHasReasoning = source.turns.some((t) => Boolean(t.reasoning?.trim()))
  const targetHasReasoning = target.turns.some((t) => Boolean(t.reasoning?.trim()))
  if (sourceHasReasoning && !targetHasReasoning) {
    const declared = target.knownDeltas.some((d) => d.category === 'reasoning')
    if (!declared) {
      silentDrops.push('undeclared_reasoning_drop')
    }
  }

  const gates: ParityGateResult[] = [
    {
      gate: 'turn_coverage',
      passed: targetTurns === sourceTurns,
      detail: `${targetTurns}/${sourceTurns} (${(turnCoverage * 100).toFixed(1)}%)`
    },
    {
      gate: 'sentinel_recall',
      passed: missingSentinels.length === 0,
      detail: `${sourceSentinels.length - missingSentinels.length}/${sourceSentinels.length} (${(sentinelRecall * 100).toFixed(1)}%)`
    },
    {
      gate: 'text_fidelity',
      passed: userTextMatchRate === 1 && assistantTextMatchRate >= 0.99,
      detail: `user=${(userTextMatchRate * 100).toFixed(1)}% assistant=${(assistantTextMatchRate * 100).toFixed(2)}%`
    },
    {
      gate: 'tool_fidelity',
      passed: tTools.length === sTools.length && toolMatchRate === 1,
      detail: `${toolMatched}/${sTools.length} (targetCount=${tTools.length})`
    },
    {
      gate: 'tool_payload_sha256',
      passed: tTools.length === sTools.length && toolPayloadShaMatches === sTools.length,
      detail: `both=${toolPayloadShaMatches}/${sTools.length} input=${(toolInputShaMatchRate * 100).toFixed(1)}% output=${(toolOutputShaMatchRate * 100).toFixed(1)}%`
    },
    {
      gate: 'attachment_integrity',
      passed: attachmentIntegrityRate === 1 && !hasOmittedImagePlaceholder,
      detail: `${attVerified}/${sVerifiedAtts.length} (${(attachmentIntegrityRate * 100).toFixed(1)}%)`
    },
    {
      gate: 'zero_silent_drops',
      passed: silentDrops.length === 0,
      detail: `silentDropCount=${silentDrops.length}`
    }
  ]

  return {
    passed: gates.every((g) => g.passed),
    targetFormat: target.source.format,
    turnCoverage,
    sourceTurns,
    targetTurns,
    sentinelRecall,
    sourceSentinels,
    missingSentinels,
    userTextMatchRate,
    assistantTextMatchRate,
    toolMatchRate,
    toolInputShaMatchRate,
    toolOutputShaMatchRate,
    toolPayloadShaMatches,
    sourceTools: sTools.length,
    targetTools: tTools.length,
    attachmentIntegrityRate,
    sourceVerifiedAttachments: sVerifiedAtts.length,
    targetVerifiedAttachments: attVerified,
    knownDeltas: target.knownDeltas,
    silentDropCount: silentDrops.length,
    silentDrops,
    gates
  }
}
