import {t} from '../../../shared/language.mjs'
import React, { useEffect, useRef, useState } from 'react'
import {
  Feather,
  Layers,
  Users,
  Globe2,
  Sparkles,
  ArrowUpRight,
  ChevronDown,
  Upload,
  AlertCircle,
  ScrollText,
  Link2,
  Bookmark,
} from 'lucide-react'
import { api, request } from './api'
import { CharacterImport } from './CharacterImport'
import { ConfirmCardDelete } from './CardActions'
import { Select } from './Select'
import { CharacterPortraitCard } from './CharacterPortraitCard'
import { Button, Modal, Empty, useSingleAction } from './Controls'
import { WorldbookEditor, type EditableWorldbook } from './WorldbookEditor'
import { MarkdownContent } from './Markdown'
import { globalOutlineGroups } from './outline-cards.mjs'
import { preparationTarget } from './preparation-navigation.mjs'
import { QuickFind, matches } from './LibraryTools'
export function CollectionPanel({
  page,
  snapshot,
  projectId,
  volume,
  run,
  action,
  openCard,
  openPortrait,
  setPage,
  setPhase,
  openPreparation,
  refresh,
}: any) {
  const [tab, setTab] = useState<'cards' | 'memories' | 'books'>('cards'),
    [books, setBooks] = useState<any[]>([]),
    [memoryUnit, setMemoryUnit] = useState(1),
    [importing, setImporting] = useState(false)
  const [query, setQuery] = useState('')
  const [group, setGroup] = useState('')
  const [deletingBook, setDeletingBook] = useState<any>(null)
  const [bookBindings, setBookBindings] = useState<any[]>([]),
    [editingBook, setEditingBook] = useState<EditableWorldbook | null>(null)
  const openingBook = useRef(false),
    currentCollection = useRef({ projectId, page })
  currentCollection.current = { projectId, page }
  const collectionCurrent = () =>
    currentCollection.current.projectId === projectId && currentCollection.current.page === page
  const loadBooks = () =>
    request('worldbooks.list', { projectId }).then((data) => {
      if (collectionCurrent()) {
        setBooks(data.books)
        setBookBindings(data.bindings ?? [])
      }
    })
  useEffect(() => {
    setTab('cards')
    setBooks([])
    setBookBindings([])
    setEditingBook(null)
    openingBook.current = false
    if (page === 'world') loadBooks().catch(() => {})
  }, [page, projectId])
  const isWorld = page === 'world'
  const showMemories = isWorld && tab === 'memories'
  const showBooks = isWorld && tab === 'books'
  const volumeCards = snapshot.cards.filter((card: any) => !card.volume || card.volume === volume)
  const settings = volumeCards.filter((card: any) => card.type === (isWorld ? 'world' : 'character'))
  const memories = isWorld ? volumeCards.filter((card: any) => card.type === 'unit-memory') : []
  const allowScope = settings.some((c: any) => c.volume) && settings.some((c: any) => !c.volume)
  useEffect(() => {
    if (!showMemories && !allowScope) setGroup('')
  }, [showMemories, allowScope])
  const visibleBooks = books.filter((b) => matches(query, b.sourceName))
  const cards = (showMemories ? memories : settings).filter(
    (c: any) =>
      matches(query, c.title, c.excerpt, c.number ? '第' + c.number + '单元' : '') &&
      (!group ||
        (showMemories
          ? group === 'valid'
            ? c.memoryValid !== false
            : c.memoryValid === false
          : group === 'volume'
            ? !!c.volume
            : !c.volume)),
  )
  const choose = (next: 'cards' | 'memories' | 'books') => {
    setTab(next)
    setQuery('')
    setGroup('')
  }
  const unitCount = (snapshot.volumes.find((item: any) => item.id === volume)?.chapterCount ?? 15) / 15
  const selectedMemoryUnit = Math.min(memoryUnit, unitCount)
  const memoryJob = snapshot.memoryStatus?.jobs
    ?.filter((job: any) => job.volume === volume && job.number === selectedMemoryUnit)
    .at(-1)
  const importBook = () =>
    run(async () => {
      const file = await api.openFile('worldbook')
      if (!file) return
      await request('worldbooks.import', { projectId, ...file })
      await loadBooks()
      if (collectionCurrent()) choose('books')
    })
  const editBook = (bookId: string) => {
    if (openingBook.current) return
    openingBook.current = true
    return run(async () => {
      try {
        const value = await request('worldbooks.edit-read', { projectId, bookId })
        if (collectionCurrent()) setEditingBook(value)
      } finally {
        if (collectionCurrent()) openingBook.current = false
      }
    })
  }
  const saveBook = async (text: string) =>
    run(async () => {
      if (!editingBook) return
      await request('worldbooks.save', {
        projectId,
        bookId: editingBook.bookId,
        expectedRevision: editingBook.revision,
        text,
      })
      await loadBooks()
      if (collectionCurrent()) setEditingBook(null)
    })
  const memoryAction = useSingleAction()
  const binding = useSingleAction()
  const bindBook = (bookId: string, enabled: boolean) =>
    binding.once(async () => run(async () => {
      await request('worldbooks.bind', { projectId, bookId, enabled })
      await loadBooks()
    }))
  const importCharacter = () => setImporting(true)
  if (page === 'outline')
    return (
      <OutlinePanel
        snapshot={snapshot}
        volume={volume}
        openCard={openCard}
        run={run}
        openPreparation={openPreparation}
      />
    )
  const openCreation = () => {
    setPhase(page === 'characters' ? 'P2' : 'P3')
    setPage('creation')
  }
  const memoryPending = ['pending', 'running'].includes(memoryJob?.state)
  const generateMemory = () =>
    action({ action: 'generate-unit-memory', volume, number: selectedMemoryUnit }, '记忆整理任务已提交')
  return (
    <>
      {importing && (
        <CharacterImport
          key={`${projectId}:${volume}`}
          {...{ projectId, volume, snapshot }}
          onClose={() => setImporting(false)}
          onChanged={() => refresh()}
        />
      )}
      <div className="section-title collection-top">
        <div className="tab-buttons">
          <button
            className={!showMemories && !showBooks ? 'active' : ''}
            aria-pressed={!showMemories && !showBooks}
            onClick={() => choose('cards')}
          >
            {isWorld ? t("设定") : t("已保存人物")} <span>{settings.length}</span>
          </button>
          {isWorld && (
            <>
              <button
                className={showMemories ? 'active' : ''}
                aria-pressed={showMemories}
                onClick={() => choose('memories')}
              >
                {t("记忆")} <span>{memories.length}</span>
              </button>
              <button
                className={showBooks ? 'active' : ''}
                aria-pressed={showBooks}
                onClick={() => choose('books')}
              >
                {t("外部世界书")} <span>{books.length}</span>
              </button>
            </>
          )}
        </div>
        <div className="button-row">
          {!isWorld && (
            <Button onClick={importCharacter}>
              <Upload size={15} />
              {t("导入角色卡")}
            </Button>
          )}
          {isWorld && (
            <Button onClick={importBook}>
              <Upload size={15} />
              {t("导入世界书")}
            </Button>
          )}
          <Button variant="primary" onClick={openCreation}>
            <Sparkles size={15} />
            {t("前往创作工坊")}
          </Button>
        </div>
      </div>
      {!!(showBooks ? books.length : showMemories ? memories.length : settings.length) && (
        <div className="collection-filters">
          <QuickFind
            label={showBooks ? t("搜索世界书") : showMemories ? t("搜索记忆或单元") : isWorld ? t("搜索设定") : t("搜索角色")}
            value={query}
            onChange={setQuery}
          />
          {!showBooks && (showMemories || allowScope) && (
            <Select aria-label={t("筛选范围")} value={group} onChange={(e) => setGroup(e.target.value)}>
              <option value="">{t("全部")}</option>
              <option value={showMemories ? 'valid' : 'global'}>{showMemories ? t("有效记忆") : t("全书共用")}</option>
              <option value={showMemories ? 'expired' : 'volume'}>{showMemories ? t("已失效") : t("本卷专属")}</option>
            </Select>
          )}
        </div>
      )}
      {showMemories && (
        <>
          <div className="memory-toolbar panel">
            <div>
              <Bookmark size={18} />
              <span>{t("单元记忆")}</span>
              <small>
                {memoryPending
                  ? t("记忆正在自动更新…")
                  : memoryJob?.state === 'failed'
                    ? t("更新失败，可重试")
                    : t("采纳正文后，自动整理完整单元")}
              </small>
            </div>
            <Select
              aria-label={t("记忆单元")}
              value={selectedMemoryUnit}
              onChange={(e) => setMemoryUnit(Number(e.target.value))}
            >
              {Array.from({ length: unitCount }, (_, i) => (
                <option value={i + 1} key={i}>
                  {t("第 {0} 单元", i + 1)}
                </option>
              ))}
            </Select>
            <Button disabled={memoryPending||memoryAction.pending} onClick={()=>memoryAction.once(generateMemory)}>
              <Sparkles size={14} />
              {t("整理／重试记忆")}
            </Button>
          </div>
          {memoryJob?.state === 'failed' && (
            <div className="notice error-notice">
              <AlertCircle size={16} />{t("第")} {selectedMemoryUnit} {t("单元记忆更新失败：")}
              {memoryJob.reason || t("请点击整理／重试记忆")}
            </div>
          )}
        </>
      )}
      {(
        showBooks
          ? books.length && !visibleBooks.length
          : (showMemories ? memories.length : settings.length) && !cards.length
      ) ? (
        <Empty title={t("没有匹配的内容")} />
      ) : showBooks ? (
        books.length ? (
          <div className="saved-card-grid">
            {visibleBooks.map((book: any) => (
              <article
                className="saved-card worldbook-card"
                data-card-kind="local"
                data-card-id={book.bookId}
                data-card-title={book.sourceName}
                key={book.bookId}
                onClick={() => editBook(book.bookId)}
              >
                <button
                  type="button"
                  data-card-edit
                  className="worldbook-card-open"
                  aria-label={t("编辑世界书 {0}", book.sourceName)}
                >
                  <Globe2 size={23} />
                  <h3>{book.sourceName}</h3>
                  <p>
                    {book.entryCount} {t("个条目 · 第")} {book.revision} {t("版")}
                  </p>
                </button>
                <button
                  hidden
                  data-card-delete
                  onClick={(event) => {
                    event.stopPropagation()
                    setDeletingBook(book)
                  }}
                />
                <footer>
                  <span className="badge">{book.activationSupported ? t("可参与激活") : t("仅保存原始资料")}</span>
                  <Button
                    disabled={binding.pending}
                    onClick={(event: React.MouseEvent) => {
                      event.stopPropagation()
                      bindBook(
                        book.bookId,
                        !bookBindings.some(
                          (binding) => binding.scope === 'project' && binding.bookId === book.bookId,
                        ),
                      )
                    }}
                  >
                    <Link2 size={14} />
                    {bookBindings.some((binding) => binding.scope === 'project' && binding.bookId === book.bookId)
                      ? t("已绑定 · 取消")
                      : t("绑定作品")}
                  </Button>
                </footer>
              </article>
            ))}
          </div>
        ) : (
          <Empty
            icon={Globe2}
            title={t("世界里，还藏着许多故事")}
            description={t("导入酒馆世界书，在预设规则下按需注入。")}
            action={
              <Button onClick={importBook}>
                <Upload size={15} />
                {t("导入世界书")}
              </Button>
            }
          />
        )
      ) : cards.length ? (
        <div className={page === 'characters' ? 'saved-card-grid character-gallery' : 'saved-card-grid collection-grid'}>
          {cards.map((card: any) =>
            page === 'characters' ? (
              <CharacterPortraitCard
                projectId={projectId}
                key={card.id}
                card={card}
                snapshot={snapshot}
                onOpen={() => run(() => openCard(card.id))}
                onPortrait={() => run(() => openPortrait(card.id))}
              />
            ) : (
              <button
                className="saved-card"
                data-card-kind="formal"
                data-card-id={card.id}
                data-card-title={card.title}
                key={card.id}
                onClick={() => run(() => openCard(card.id))}
              >
                <span className="card-type">
                  {card.type === 'character' ? (
                    <Users size={18} />
                  ) : card.type === 'unit-memory' ? (
                    <Bookmark size={18} />
                  ) : (
                    <ScrollText size={18} />
                  )}
                </span>
                <h3>{card.title}</h3>
                <MarkdownContent className="card-excerpt" text={card.excerpt} />
                <footer>
                  <span>
                    {card.type === 'unit-memory'
                      ? card.memoryValid === false
                        ? t("记忆已失效，等待更新")
                        : t("单元记忆")
                      : t("正式设定")}
                    {card.number ? t(" · 第 {0} 单元", card.number) : ''}
                  </span>
                  <ArrowUpRight size={16} />
                </footer>
              </button>
            ),
          )}
        </div>
      ) : showMemories ? (
        <Empty icon={Bookmark} title={t("暂无单元记忆")} description={t("完整单元的正文采纳后，将在这里整理记忆。")} />
      ) : (
        <Empty
          icon={isWorld ? Layers : Users}
          title={isWorld ? t("暂无世界设定") : t("让故事中的人，拥有姓名")}
          description={t("在创作工坊生成并采纳后，完整设定会保存在这里。")}
          action={
            <Button onClick={openCreation}>
              <Feather size={15} />
              {t("去构思")}
            </Button>
          }
        />
      )}
      {deletingBook && (
        <ConfirmCardDelete
          title={deletingBook.sourceName}
          description={t("删除整个世界书及所有版本，同时解除作品绑定。")}
          onClose={() => setDeletingBook(null)}
          onConfirm={async () => {
            await request('worldbooks.delete', {
              projectId,
              bookId: deletingBook.bookId,
              expectedRevision: deletingBook.revision,
            })
            await loadBooks()
            setQuery('')
          }}
        />
      )}
      {editingBook && (
        <Modal wide title={t("编辑世界书")} onClose={() => setEditingBook(null)}>
          <WorldbookEditor
            key={`${projectId}:${editingBook.bookId}:${editingBook.revision}`}
            record={editingBook}
            onSave={saveBook}
            onCancel={() => setEditingBook(null)}
          />
        </Modal>
      )}
    </>
  )
}
function OutlinePanel({ snapshot, volume, openCard, run, openPreparation }: any) {
  const groups = globalOutlineGroups(snapshot.cards),
    plans = snapshot.cards.filter(
      (c: any) => ['volume-outline', 'unit', 'chapter-collection'].includes(c.type) && c.volume === volume,
    )
  const [unit, setUnit] = useState('')
  const units = [...new Set<number>(plans.map((c: any) => c.number).filter(Boolean))].sort((a, b) => a - b)
  const go = openPreparation
  const globalTarget = preparationTarget(snapshot.volumes, volume, 'P0').volume,
    globalElsewhere = globalTarget !== volume,
    globalVolumeTitle = snapshot.volumes.find((v: any) => v.id === globalTarget)?.title ?? '第一卷'
  const cardButton = (card: any) => (
    <button
      className="saved-card"
      data-card-kind="formal"
      data-card-id={card.id}
      data-card-title={card.title}
      key={card.id}
      onClick={() => run(() => openCard(card.id))}
    >
      <span className="card-type">
        <ScrollText size={18} />
      </span>
      <h3>{card.title}</h3>
      <MarkdownContent className="card-excerpt" text={card.excerpt} />
      <footer>
        <span>{card.number ? t("第 {0} 单元", card.number) : t("已保存")}</span>
        <ArrowUpRight size={16} />
      </footer>
    </button>
  )
  return (
    <div className="outline-layout">
      <section className="outline-volume" aria-label={t("当前卷规划")}>
        <div className="section-title collection-top">
          <div>
            <span className="eyebrow">THIS VOLUME</span>
            <h2>{t("当前卷规划")}</h2>
          </div>
          {units.length > 0 && (
            <Select aria-label={t("定位单元")} value={unit} onChange={(e) => setUnit(e.target.value)}>
              <option value="">{t("全部规划")}</option>
              {units.map((n) => (
                <option key={n} value={n}>
                  {t("第 {0} 单元", n)}
                </option>
              ))}
            </Select>
          )}
          <Button variant="primary" onClick={() => go('P4')}>
            <Sparkles size={15} />
            {t("前往创作工坊")}
          </Button>
        </div>
        {plans.length ? (
          <div className="saved-card-grid collection-grid">
            {plans.filter((c: any) => !unit || c.number === Number(unit)).map(cardButton)}
          </div>
        ) : (
          <div className="gentle-empty">
            <Layers size={24} />
            <span>{t("本卷还没有已采纳的规划。")}</span>
            <Button onClick={() => go('P4')}>{t("去规划这一卷")}</Button>
          </div>
        )}
      </section>
      <section className="outline-global" aria-label={t("全书设定")}>
        <div className="section-title">
          <div>
            <span className="eyebrow">THE HEART OF YOUR STORY</span>
            <h2>{t("全书设定")}</h2>
            <p className="hint">{t("创作起点与九张全书卡，供所有卷共同使用。")}</p>
          </div>
          <span className="badge">{t("全书共用")}</span>
        </div>
        {groups.map((group: any) => (
          <details className="outline-group" key={group.title} open>
            <summary>
              <span>
                <ChevronDown size={16} />
                {group.title}
              </span>
              <small>
                {group.items.filter((item: any) => item.card).length} / {group.items.length} {t("张已保存")}
              </small>
            </summary>
            <div className="saved-card-grid collection-grid">
              {group.items.map((item: any) =>
                item.card ? (
                  cardButton(item.card)
                ) : (
                  <div className="saved-card missing-card" key={item.title}>
                    <span className="card-type">
                      <ScrollText size={18} />
                    </span>
                    <h3>{item.title}</h3>
                    <p>{group.phase ? t("尚未采纳，前往创作工坊完善这张卡。") : t("当前作品未保存创作起点卡。")}</p>
                    <footer>
                      <span>{t("待完善")}</span>
                      {group.phase && (
                        <Button onClick={() => go(group.phase)}>
                          {t("前往")} {globalElsewhere ? `${globalVolumeTitle} ${group.phase}` : group.phase}
                          <ArrowUpRight size={14} />
                        </Button>
                      )}
                    </footer>
                  </div>
                ),
              )}
            </div>
          </details>
        ))}
      </section>
    </div>
  )
}
