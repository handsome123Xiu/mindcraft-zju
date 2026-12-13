export const FORMULA_VERSION = 'completion-aesthetics-mvptp-v3';
export const DEFAULT_PRICE = Object.freeze({
    model: 'deepseek-flash', currency: 'CNY', per: 1000000, date: '2026-11-30',
    cachedInput: 0.04, uncachedInput: 2, output: 8, source: 'DeepSeek 官方高峰参考价',
});
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const round = (value) => Math.round(value * 1e9) / 1e9;
export const completionRatings = (task, id) => task.freedom === 'free' && ['P1','P2'].includes(id)
    ? [0,0.25,0.5,0.75,1] : [0,1];

export function usageFromRecords(records, price = DEFAULT_PRICE, mode = 'reported-cache') {
    let input = 0, output = 0, cached = 0, missing = 0, unknownCache = 0;
    for (const { usage } of records) {
        const sent = usage?.input_tokens ?? usage?.prompt_tokens;
        const received = usage?.output_tokens ?? usage?.completion_tokens;
        if (!count(sent) || !count(received)) {
            missing++;
            continue;
        }
        input += sent;
        output += received;
        const hit = usage.prompt_cache_hit_tokens ?? usage.input_tokens_details?.cached_tokens
            ?? usage.prompt_tokens_details?.cached_tokens
            ?? (count(usage.prompt_cache_miss_tokens) ? sent - usage.prompt_cache_miss_tokens : null);
        if (!count(hit) || hit > sent) unknownCache++;
        else cached += hit;
    }
    const assumedMiss = mode === 'all-input-uncached';
    const priced = price && !missing && (!unknownCache || assumedMiss);
    const cachedInput = assumedMiss ? 0 : unknownCache ? null : cached;
    const uncachedInput = assumedMiss ? input : unknownCache ? null : input - cached;
    const cost = priced ? round((cachedInput * price.cachedInput + uncachedInput * price.uncachedInput
        + output * price.output) / price.per) : null;
    return {
        input, output, cachedInput, uncachedInput, knownTokens: input + output,
        tokens: missing ? null : input + output, missing, unknownCache, requests: records.length,
        cost, price, pricingMode: mode,
    };
}

export function score(task, judgment, metrics = {}) {
    const ratings = judgment.checks ?? {};
    const weights = task.freedom === 'strict' ? [0.85,0.15] : task.freedom === 'free' ? [0.5,0.5] : [0.7,0.3];
    let verifiedPoints = 0, unresolvedWeight = 0;
    const unresolvedChecks = [];
    if (!judgment.noArtifact) {
        for (const check of task.criteria) {
            const rating = ratings[check.id];
            const legal = completionRatings(task,check.id);
            if (rating == null) {
                unresolvedChecks.push(check.id);
                unresolvedWeight += check.weight;
                continue;
            }
            if (!legal.includes(rating)) throw new Error('评分项无效：' + check.id);
            verifiedPoints += check.weight * rating;
        }
    }
    const P = unresolvedChecks.length ? null : round(verifiedPoints);
    const A = judgment.noArtifact ? 0 : judgment.aesthetics?.status === 'ok' ? judgment.aesthetics.score : null;
    const S = P == null || A == null ? null : round(P*weights[0] + A*weights[1]);
    const scoreRange = S == null ? {
        min:round(verifiedPoints*weights[0]+(A??0)*weights[1]),
        max:round((verifiedPoints+unresolvedWeight)*weights[0]+(A??100)*weights[1]),
    } : null;
    const mvptp = S != null && metrics.cost > 0 ? round(S / metrics.cost) : null;
    return {
        completionScore: P, aestheticsScore: A, score: S, mvptp, scoreRange, unresolvedChecks,
        complete: P == null ? null : P === 100, aestheticsApplicable: true,
    };
}

export function scoreBreakdown(task, judgment, metrics) {
    return {
        version: FORMULA_VERSION,
        completionVersion: judgment.completionVersion ?? null,
        ...score(task, judgment, metrics),
        criteria: task.criteria.map((check) => {
            const rating = judgment.noArtifact ? 0 : judgment.checks?.[check.id] ?? null;
            return { ...check, rating, points: rating == null ? null : round(check.weight * rating),
                reference: judgment.referenceChecks?.[check.id] ?? null,
                source: judgment.completion?.[check.id]?.source ?? null,
                evidence_ids: judgment.completion?.[check.id]?.evidence_ids ?? [],
                reason: judgment.completion?.[check.id]?.reason ?? null };
        }),
        aestheticAnalyses: judgment.aesthetics?.analyses ?? null,
        tokens: metrics.tokens ?? null, seconds: metrics.seconds ?? null,
        cost: metrics.cost ?? null, price: metrics.price ?? null, pricingMode: metrics.pricingMode,
        formula: 'S = wP × P + wA × A; MVPTP = S / C（分/元）',
    };
}
