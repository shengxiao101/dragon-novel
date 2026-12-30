import {t} from '../../../shared/language.mjs'
import { short } from './workspace-labels'
export function UsageSummary({ job }: any) {
  const usage = job?.usageNormalized
  if (!usage) return null
  const format = (value: any) => (typeof value === 'number' ? short(value) : '—')
  return (
    <div className="usage-summary">
      <div>
        <span>{t("输入 tokens")}</span>
        <b>{format(usage.promptTokens)}</b>
      </div>
      <div>
        <span>{t("输出 tokens")}</span>
        <b>{format(usage.completionTokens)}</b>
      </div>
      <div>
        <span>{t("缓存命中")}</span>
        <b>{usage.cache?.hitRate == null ? t("未上报") : (usage.cache.hitRate * 100).toFixed(1) + '%'}</b>
      </div>
    </div>
  )
}
