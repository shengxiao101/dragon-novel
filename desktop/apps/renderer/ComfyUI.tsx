import {t} from '../../../shared/language.mjs'
import React, { useEffect, useRef, useState } from 'react'
import {
  ImagePlus,
  Link2,
  LoaderCircle,
  Save,
  Sparkles,
  StopCircle,
  Upload,
  Maximize2,
  Minimize2,
  Dices,
  RotateCcw,
} from 'lucide-react'
import { api, request, workflow } from './api'
import { Select } from './Select'
import { reportError } from './notification-store.mjs'
import { numberDraft } from './number-input'

const Button = ({ children, primary = false, ...props }: any) => (
  <button type="button" className={`button ${primary ? 'primary' : ''}`} {...props}>
    {children}
  </button>
)

export function ComfySettings({ run, onBusyChange, onDirtyChange }: any) {
  const [config, setConfig] = useState<any>(null),
    [checkpoints, setCheckpoints] = useState<string[]>([]),
    [busy, setBusy] = useState(false),
    [tested, setTested] = useState(''),
    [loadFailed, setLoadFailed] = useState(false),
    [loadVersion, setLoadVersion] = useState(0)
  const lock = useRef(false)
  const saved = useRef('')
  const dirty = config !== null && saved.current !== JSON.stringify(config)
  React.useLayoutEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange])
  useEffect(() => {
    let alive = true
    setLoadFailed(false)
    request('comfy.read')
      .then((data) => {
        if (alive) {
          saved.current = JSON.stringify(data.config)
          setConfig(data.config)
        }
      })
      .catch(() => {
        if (alive) setLoadFailed(true)
      })
    return () => {
      alive = false
    }
  }, [loadVersion])
  const execute = (fn: () => Promise<any>, message?: string) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    onBusyChange(true)
    return run(async () => {
      try {
        return await fn()
      } finally {
        lock.current = false
        setBusy(false)
        onBusyChange(false)
      }
    }, message)
  }
  const change = (key: string, value: any) => setConfig((old: any) => ({ ...old, [key]: value }))
  if (!config)
    return (
      <div className="settings-form comfy-loading">
        {loadFailed ? (
          <>
            <span>{t("读取 ComfyUI 设置失败")}</span>
            <Button onClick={() => setLoadVersion((n) => n + 1)}>{t("重新读取")}</Button>
          </>
        ) : (
          <>
            <LoaderCircle className="spin" size={19} />
            {t("正在读取 ComfyUI 设置…")}
          </>
        )}
      </div>
    )
  const custom = Boolean(config.workflow?.trim())
  const validDefaults =
    [config.width, config.height].every((n) => n >= 256 && n <= 2048 && n % 8 === 0) &&
    Number.isInteger(config.steps) &&
    config.steps >= 1 &&
    config.steps <= 100 &&
    config.cfg >= 1 &&
    config.cfg <= 30
  return (
    <fieldset className="settings-form comfy-settings" disabled={busy} aria-busy={busy}>
      <div className="comfy-intro">
        <ImagePlus size={26} />
        <div>
          <h3>{t("让人物拥有自己的模样")}</h3>
          <p>{t("连接本机 ComfyUI，为角色生成立绘。图片保存在作品内，可随作品备份。")}</p>
        </div>
      </div>
      <label className="field">
        <span>{t("ComfyUI 地址")}</span>
        <input
          aria-label={t("ComfyUI 地址")}
          value={config.url}
          placeholder="http://127.0.0.1:8188"
          onChange={(e) => {
            change('url', e.target.value)
            setTested('')
            setCheckpoints([])
          }}
        />
      </label>
      <div className="button-row">
        <Button
          onClick={() =>
            execute(async () => {
              setTested('')
              setCheckpoints([])
              const result = await request('comfy.test', { url: config.url })
              setCheckpoints(result.checkpoints)
              setTested(config.url)
              if (!result.checkpoints.includes(config.checkpoint))
                change('checkpoint', result.checkpoints[0] ?? '')
              return result
            }, 'ComfyUI 连接成功')
          }
        >
          <Link2 size={14} />
          {busy ? t("正在处理…") : t("测试连接并获取模型")}
        </Button>
        {tested && tested === config.url && (
          <span className="hint">{t("已连接 ·")} {checkpoints.length} {t("个 Checkpoint")}</span>
        )}
      </div>
      <fieldset className="comfy-defaults" disabled={custom && validDefaults}>
        <label className="field">
          <span>{t("Checkpoint 模型")}</span>
          <Select
            aria-label={t("Checkpoint 模型")}
            value={config.checkpoint}
            onChange={(e) => change('checkpoint', e.target.value)}
          >
            <option value="">{t("请选择模型，或使用自定义工作流")}</option>
            {[...new Set([config.checkpoint, ...checkpoints].filter(Boolean))].map((name: any) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </Select>
        </label>
        <div className="two-fields">
          {[
            ['width', '图片宽度', 256, 2048, 8],
            ['height', '图片高度', 256, 2048, 8],
            ['steps', '采样步数', 1, 100, 1],
            ['cfg', 'CFG', 1, 30, 0.5],
          ].map(([key, label, min, max, step]) => (
            <label className="field" key={key}>
              <span>{t(label)}</span>
              <input
                aria-label={String(label)}
                type="number"
                min={min}
                max={max}
                step={step}
                value={config[key]}
                onChange={(e) => change(String(key), numberDraft(e.target.value))}
              />
            </label>
          ))}
        </div>
      </fieldset>
      <label className="field">
        <span>{t("立绘提示词格式")}</span>
        <Select
          aria-label={t("立绘提示词格式")}
          value={config.promptStyle ?? 'auto'}
          onChange={(e) => change('promptStyle', e.target.value)}
        >
          <option value="auto">{t("自动 · 根据工作流选择")}</option>
          <option value="natural">{t("英文自然语言 · 场景描述")}</option>
          <option value="tags">{t("英文标签 · 逗号分隔")}</option>
          <option value="compact">{t("精简英文短语")}</option>
        </Select>
      </label>
      <label className="field">
        <span>{t("默认负向提示词")}</span>
        <textarea
          aria-label={t("默认负向提示词")}
          rows={3}
          maxLength={8000}
          value={config.negative}
          onChange={(e) => change('negative', e.target.value)}
        />
      </label>
      <details className="comfy-workflow">
        <summary>
          {t("自定义 API 工作流")}{' '}
          <small>
            {custom ? t("已启用 · 模型和采样参数由工作流决定") : t("可选 · 适用于 Anima、LoRA 等工作流")}
          </small>
        </summary>
        <p className="hint">
          {t("导入 ComfyUI 的 API 格式 JSON。在正向节点放入")} {'{{prompt}}'}{t("，负向节点可用")} {'{{negative}}'}
          {t("，种子可用")} {'{{seed}}'}{t("，并保留 SaveImage 节点。自定义工作流启用时，模型和采样参数以工作流为准。")}
        </p>
        <Button
          onClick={() =>
            execute(async () => {
              const file = await api.openFile('workflow')
              if (file) {
                if (new Blob([file.text]).size > 262144) throw Error('API 工作流最多 256 KiB')
                change('workflow', file.text)
              }
              return false
            })
          }
        >
          <Upload size={14} />
          {t("导入 API 工作流")}
        </Button>
        <label className="field">
          <span>{t("API 工作流 JSON")}</span>
          <textarea
            aria-label={t("API 工作流 JSON")}
            className="workflow-source"
            rows={9}
            maxLength={262144}
            value={config.workflow ?? ''}
            placeholder={t("留空使用上方 Checkpoint 和采样参数")}
            onChange={(e) => change('workflow', e.target.value)}
          />
        </label>
      </details>
      <footer className="modal-actions">
        <Button
          primary
          disabled={[config.width, config.height, config.steps, config.cfg].includes('')}
          onClick={() =>
            execute(async () => {
              const result = await request('comfy.save', { config, expectedRevision: config.revision })
              saved.current = JSON.stringify(result.config)
              setConfig(result.config)
              return result
            }, 'ComfyUI 设置已保存')
          }
        >
          <Save size={14} />
          {t("保存 ComfyUI 设置")}
        </Button>
      </footer>
    </fieldset>
  )
}

export function PortraitPanel({ projectId, card }: any) {
  const [data, setData] = useState<any>(null)
  const [config, setConfig] = useState<any>(null)
  const [positive, setPositive] = useState(''),
    [negative, setNegative] = useState('')
  const [instructions, setInstructions] = useState(''),
    [seed, setSeed] = useState('')
  const [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false)
  const [zoom, setZoom] = useState(false),
    [broken, setBroken] = useState('')
  const lock = useRef(false),
    alive = useRef(false),
    version = useRef<string | undefined>(undefined)
  const pendingPrompt = useRef<string | undefined>(undefined),
    initialized = useRef(false)
  const refresh = useRef<() => Promise<void>>(async () => {})

  useEffect(() => {
    alive.current = true
    let active = true,
      sequence = 0,
      timer: number
    const load = async () => {
      const ticket = ++sequence
      window.clearTimeout(timer)
      try {
        const [next, settings] = await Promise.all([
          request('portrait.read', { projectId, cardId: card.id, portraitVersion: version.current }),
          initialized.current ? null : request('comfy.read'),
        ])
        if (!active || ticket !== sequence) return
        setFailed(false)
        const { portrait, portraitJob, promptJob } = next
        version.current = portrait?.id
        setData((old: any) => ({
          ...next,
          portrait: portrait
            ? {
                ...portrait,
                image: portrait.image ?? (old?.portrait?.id === portrait.id ? old.portrait.image : null),
              }
            : null,
        }))
        if (!initialized.current) {
          initialized.current = true
          setConfig(settings.config)
          const source = portraitJob?.state === 'running' ? portraitJob : portrait
          setPositive(source?.prompt ?? '')
          setNegative(source?.negative ?? settings.config.negative)
          if (portraitJob?.state === 'running' && portraitJob.fixedSeed != null)
            setSeed(String(portraitJob.fixedSeed))
          if (
            promptJob &&
            (promptJob.state === 'running' ||
              !source ||
              promptJob.startedAt > (portraitJob?.startedAt ?? portrait?.createdAt))
          ) {
            pendingPrompt.current = promptJob.id
          }
        }
        if (promptJob && promptJob.id === pendingPrompt.current && promptJob.state !== 'running') {
          pendingPrompt.current = undefined
          if (
            promptJob.state === 'completed' &&
            promptJob.expectedVersion === card.version &&
            promptJob.candidate
          ) {
            setPositive(promptJob.candidate.positive)
            setNegative(promptJob.candidate.negative)
          }
        }
        if (portraitJob?.state === 'running' || promptJob?.state === 'running')
          timer = window.setTimeout(load, 1000)
      } catch {
        if (active && ticket === sequence) setFailed(true)
      }
    }
    refresh.current = load
    void load()
    return () => {
      active = false
      alive.current = false
      window.clearTimeout(timer)
    }
  }, [projectId, card.id, card.version])

  async function command(input: any) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    try {
      const result = await workflow(projectId, input)
      if (!alive.current) return
      if (result.characterJob) pendingPrompt.current = result.characterJob.id
      await refresh.current()
    } catch (error) {
      reportError(error)
    } finally {
      lock.current = false
      if (alive.current) setBusy(false)
    }
  }
  if (failed)
    return (
      <div className="comfy-loading">
        {t("立绘读取失败")}<Button onClick={() => refresh.current()}>{t("重新读取")}</Button>
      </div>
    )
  if (!data || !config)
    return (
      <div className="comfy-loading">
        <LoaderCircle className="spin" size={17} />
        {t("正在读取立绘…")}
      </div>
    )
  const { portrait, portraitJob: renderJob, promptJob } = data
  const rendering = renderJob?.state === 'running',
    prompting = promptJob?.state === 'running'
  const working = busy || rendering || prompting
  const validSeed = !seed || (/^\d+$/.test(seed) && Number.isSafeInteger(Number(seed)))
  const hasImage = portrait?.image && broken !== portrait.id
  const configured = config.workflow || config.checkpoint
  const latest = promptJob?.startedAt > (renderJob?.startedAt ?? '') ? promptJob : renderJob
  const candidate =
    promptJob?.expectedVersion === card.version && promptJob?.candidate?.positive === positive
      ? promptJob.candidate
      : null
  const generate = () =>
    command({
      action: 'portrait-start',
      cardId: card.id,
      expectedVersion: card.version,
      prompt: positive,
      ...(config.supportsNegative ? { negative } : {}),
      ...(seed && config.supportsSeed ? { seed: Number(seed) } : {}),
    })
  const compose = () =>
    command({
      action: 'character-portrait-prompt',
      mode: positive.trim() ? 'polish' : 'generate',
      volume: card.volume,
      cardId: card.id,
      expectedVersion: card.version,
      state: card.character.state,
      effectiveFrom: card.character.effectiveFrom,
      positive,
      negative,
      instructions,
    })
  return (
    <div className={'portrait-panel' + (zoom ? ' is-zoomed' : '')}>
      <div className="portrait-art">
        {hasImage ? (
          <button
            className="portrait-enlarge"
            aria-label={zoom ? t("还原预览") : t("放大立绘")}
            onClick={(e) => {
              e.currentTarget.scrollTop = 0
              setZoom(!zoom)
            }}
          >
            <img
              src={portrait.image}
              alt={card.title + t('的角色立绘')}
              onError={() => {
                setBroken(portrait.id)
                setZoom(false)
              }}
            />
            <span>{zoom ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</span>
          </button>
        ) : (
          <div className="portrait-empty">
            <ImagePlus size={38} strokeWidth={1.25} />
            <h3>{portrait ? t("原图不可用") : rendering ? t("正在描绘人物…") : t("给角色一张面孔")}</h3>
            <p>{portrait ? t("可以沿用上次的提示词重新生成。") : t("立绘随作品保存，不会改变角色设定。")}</p>
          </div>
        )}
        {rendering ? (
          <div className="portrait-progress" role="status">
            <LoaderCircle size={15} className="spin" />
            {t("ComfyUI 正在生成")}
          </div>
        ) : (
          hasImage && (
            <div className="portrait-caption">
              <span>
                {portrait.appearanceChanged ? t("外貌已更新，当前为旧立绘") : portrait.model || t("已保存立绘")}
              </span>
              {portrait.width && (
                <span>
                  {portrait.width} × {portrait.height}
                </span>
              )}
            </div>
          )
        )}
      </div>
      <div className="portrait-controls" hidden={zoom}>
        <div className="portrait-form">
          <div className="portrait-config">
            <ImagePlus size={16} />
            <span>
              {config.workflow ? t("自定义工作流") : config.checkpoint || t("请先在偏好设置中配置 ComfyUI")}
              {configured &&
                ' · ' +
                  (config.resolvedStyle === 'natural'
                    ? t('自然语言')
                    : config.resolvedStyle === 'tags'
                      ? t('英文标签')
                      : t('英文短语'))}
            </span>
            {!config.workflow && config.checkpoint && (
              <small>
                {config.width} × {config.height}
              </small>
            )}
          </div>
          <label className="field">
            <span>
              {t("给提示词的补充要求")} <small>{t("可选")}</small>
            </span>
            <textarea
              aria-label={t("给提示词的补充要求")}
              rows={2}
              maxLength={20000}
              disabled={working}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder={t("例如，逆光下的海港，半身近景，风吹起衣领…")}
            />
          </label>
          <div className="portrait-heading">
            <label htmlFor="portrait-positive">{t("正向提示词")}</label>
            {prompting ? (
              <Button
                disabled={busy}
                onClick={() => command({ action: 'character-stop', characterJobId: promptJob.id })}
              >
                <StopCircle size={14} />
                {t("停止构思")}
              </Button>
            ) : (
              <Button
                disabled={working || !card.character?.state}
                onClick={compose}
                title={
                  !positive.trim() && config.resolvedStyle !== 'compact'
                    ? t("首轮描述过短时，最多再请求一次文字模型补全细节。")
                    : undefined
                }
              >
                <Sparkles size={14} />
                {positive.trim() ? t("让龙娘润色提示词") : t("让龙娘生成提示词")}
              </Button>
            )}
          </div>
          <textarea
            id="portrait-positive"
            aria-label={t("正向提示词")}
            rows={positive.length > 320 ? 7 : 4}
            maxLength={12000}
            disabled={working}
            value={positive}
            onChange={(e) => setPositive(e.target.value)}
            placeholder={prompting ? t("龙娘正在构思…") : t("填写画面描述，或让龙娘根据角色资料构思。")}
          />
          {config.supportsNegative ? (
            <label className="field">
              <span>{t("负向提示词")}</span>
              <textarea
                aria-label={t("负向提示词")}
                rows={2}
                maxLength={8000}
                disabled={working}
                value={negative}
                onChange={(e) => setNegative(e.target.value)}
              />
            </label>
          ) : (
            <span className="hint">{t("负向提示词由工作流决定")}</span>
          )}
          {config.supportsSeed && (
            <div className="portrait-seed">
              <label htmlFor="portrait-seed">{t("种子")}</label>
              <input
                id="portrait-seed"
                inputMode="numeric"
                placeholder={t("随机")}
                disabled={working}
                value={seed}
                maxLength={16}
                aria-invalid={!validSeed}
                onChange={(e) => setSeed(e.target.value)}
              />
              {seed ? (
                <Button disabled={working} onClick={() => setSeed('')}>
                  <Dices size={14} />
                  {t("随机")}
                </Button>
              ) : (
                portrait?.seed != null && (
                  <Button
                    disabled={working}
                    title={String(portrait.seed)}
                    onClick={() => setSeed(String(portrait.seed))}
                  >
                    <RotateCcw size={13} />
                    {t("沿用上次")}
                  </Button>
                )
              )}
            </div>
          )}
          {!validSeed && <span className="hint">{t("请输入 0 至 9007199254740991 的整数")}</span>}
          {!!candidate?.warnings?.length && <span className="hint">{candidate.warnings.join('；')}</span>}
          {candidate?.explanation && (
            <details className="hint">
              <summary>{t("构思说明")}</summary>
              {candidate.explanation}
            </details>
          )}
          {!working && latest?.reason && latest.state !== 'completed' && (
            <span className="hint">{latest.reason}</span>
          )}
        </div>
        <div className="portrait-footer">
          <span>
            {rendering
              ? t("关闭窗口后继续生成")
              : prompting
                ? promptJob.refining
                  ? t("正在补全画面细节…")
                  : t("正在构思提示词…")
                : hasImage
                  ? t("生成成功后更新卡面")
                  : t("生成后自动展示在角色卡面")}
          </span>
          {rendering ? (
            <Button
              disabled={busy}
              title={t("仅停止等待，本机队列可能仍在运行")}
              onClick={() => command({ action: 'portrait-stop', portraitJobId: renderJob.id })}
            >
              <StopCircle size={14} />
              {t("停止等待")}
            </Button>
          ) : (
            <Button
              primary
              disabled={working || !configured || !positive.trim() || !validSeed}
              onClick={generate}
            >
              <ImagePlus size={15} />
              {t("生成角色立绘")}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
