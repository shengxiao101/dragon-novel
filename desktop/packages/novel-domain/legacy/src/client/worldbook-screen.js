export function WorldbookScreen(props) {
  const { t, data } = props
  // Hoisted: the worldbook tab must survive a screen switch (audit B08).
  const [tab, setTab] = useScreenState(props.screenState, 'worldbookTab')
  const tabs = [
    ['entries', t('worldbook.entries')],
    ['tester', t('worldbook.tester')],
    // The binding layer answers a question the interface could not answer at all:
    // 「这次生成会用哪几本书」. The Host side has been complete since the audit
    // (six scopes, ordering provenance, dangling-binding reports) and no screen
    // reached it, so the author had no way to see or set it.
    ['binding', t('worldbook.binding')],
    // The timed clock. `sticky` / `cooldown` / `delay` decide whether an entry
    // activates, and nothing showed them — so an entry that had gone quiet looked
    // exactly like an entry whose key no longer matched.
    ['clock', t('worldbook.clock')],
    ['settings', t('worldbook.settings')],
  ]
  // The library. `props.worldbookLibrary` is the stored set of books; the
  // selection lives one level up in `WorkshopView` so the tester and the list
  // cannot disagree about which book is under test.
  const library = props.worldbookLibrary ?? { phase: 'idle', available: false, items: [], reason: '' }
  const selected = props.selectedWorldbook
  // ---- the binding layer and the timed clock ------------------------------
  //
  // Both were implemented on the Host and reachable from nothing. The wiring
  // check (`tools/check-ui-wiring.mjs`) named them as gaps by plan step, which is
  // what made them visible: eleven world-book methods with no caller.
  const [bindings, setBindings] = React.useState({ phase: 'idle', available: false, items: [], scopes: [], reason: '', note: '' })
  const [resolution, setResolution] = React.useState({ phase: 'idle', available: false, books: [], sources: [], missing: [], reason: '' })
  const [clock, setClock] = React.useState({ phase: 'idle', available: false, state: null, reason: '', note: '' })
  const [bindingScope, setBindingScope] = React.useState('project')
  const [bindingKey, setBindingKey] = React.useState('')
  // ---- C-02：写入的**忙锁**与**请求序号** --------------------------------
  //
  // 绑定 / 解绑、提交 / 丢弃效果这四个按钮各是一个 `onClick` 加一次 `.then`，
  // 两处缺口叠在一起：
  //
  // 1. **并发写**。`disabled` 只在**重新渲染之后**才生效，而 React 的一次渲染不等于
  //    一次点击的间隔 —— 双击、按住 Enter、或一次程序化调用都能在 `disabled` 落地前
  //    走到处理函数。两次 `setWorldbookBinding` 写的是同一个文件，后一次覆盖前一次。
  // 2. **乱序响应**。两个请求并发时，先发的不一定先回。慢的那个后落地，于是界面
  //    被**旧值**覆盖 —— 用户看到的是他刚刚改掉的那一版。
  //
  // 两件事要两个东西，缺一个都不够：忙锁（`*Busy`）挡掉第二次请求，序号（`*Seq`）
  // 保证只有**最新**那次的响应能写状态。忙锁是状态（要进渲染，按钮要禁用），
  // 序号是 `useRef`（它不该触发渲染，而且必须在同一次事件里同步自增）。
  //
  // 提交与丢弃**共用一把锁**：它们是同一个"待结算效果"的两种结果，允许一前一后
  // 各飞一次请求，等于让作者自己猜最后落地的到底是哪一个。
  const [bindingBusy, setBindingBusy] = React.useState(false)
  const bindingSeq = React.useRef(0)
  const bindingLock = React.useRef(false)
  const [effectsBusy, setEffectsBusy] = React.useState(false)
  const effectsSeq = React.useRef(0)
  const entryWriteLock = React.useRef(false)
  const wbRoot = props.root ?? ''
  const [bookExport, setBookExport] = React.useState({ open: false, phase: 'idle', form: 'raw', text: '', reason: '', note: '' })
  const bookExportSeq = React.useRef(0)
  const bookExportBusy = React.useRef(false)
  React.useEffect(() => {
    bookExportSeq.current += 1
    bookExportBusy.current = false
    setBookExport({ open: false, phase: 'idle', form: 'raw', text: '', reason: '', note: '' })
    return () => { bookExportSeq.current += 1; bookExportBusy.current = false }
  }, [wbRoot, selected?.bookId, selected?.revision, data])
  const closeBookExport = () => {
    bookExportSeq.current += 1
    bookExportBusy.current = false
    setBookExport((previous) => ({ ...previous, open: false, phase: 'idle' }))
  }
  const runBookExport = (form) => {
    if (!selected || bookExportBusy.current || typeof data.exportWorldbook !== 'function') return
    bookExportBusy.current = true
    const seq = ++bookExportSeq.current
    const payload = { bookId: selected.bookId, revision: selected.revision, form }
    setBookExport({ open: true, phase: 'loading', form, text: '', reason: '', note: '' })
    Promise.resolve().then(() => data.exportWorldbook(wbRoot, payload)).then((outcome) => {
      if (seq !== bookExportSeq.current) return
      setBookExport({ ...outcome, open: true, phase: outcome.available ? 'done' : 'error', form, reason: outcome.reason || '', note: '' })
    }, (error) => {
      if (seq === bookExportSeq.current) setBookExport({ open: true, phase: 'error', form, text: '', reason: String(error?.message ?? error), note: '' })
    }).finally(() => { if (seq === bookExportSeq.current) bookExportBusy.current = false })
  }
  const bookExportDialog = !bookExport.open ? null : h(Dialog, {
    id: 'dsw-worldbook-export-dialog', t, title: t('worldbook.export.title'), size: 'wide', onClose: closeBookExport,
  },
    h('p', { className: 'dsw-muted' }, t(bookExport.form === 'raw' ? 'worldbook.export.rawHint' : 'worldbook.export.normalizedHint')),
    bookExport.phase === 'loading' ? h(Skeleton, { t, lines: 4 }) : null,
    bookExport.phase === 'error' ? h('div', null,
      h('p', { className: 'dsw-note dsw-note-warn', role: 'alert' }, bookExport.reason),
      h('button', { id: 'dsw-worldbook-export-retry', type: 'button', className: 'dsw-button', onClick: () => runBookExport(bookExport.form) }, t('common.retry'))) : null,
    bookExport.phase !== 'done' ? null : h('div', null,
      h('p', { className: 'dsw-muted' }, bookExport.bookId + ' · ' + fill(t('worldbook.export.details'), { revision: bookExport.revision, bytes: bookExport.bytes, format: bookExport.sourceFormat })),
      h('label', { className: 'dsw-form-label', htmlFor: 'dsw-worldbook-export-text' }, t('worldbook.export.text')),
      h('textarea', { id: 'dsw-worldbook-export-text', className: 'dsw-textarea dsw-export-text', readOnly: true, value: bookExport.text, rows: 12 }),
      h('div', { className: 'dsw-actions' },
        h('button', { type: 'button', className: 'dsw-button', onClick: async () => {
          const seq = bookExportSeq.current
          const copied = await copyText(bookExport.text)
          if (seq === bookExportSeq.current) setBookExport((previous) => ({ ...previous, note: t(copied ? 'common.copied' : 'worldbook.export.manual') }))
        } }, t('common.copy')),
        h('button', { type: 'button', className: 'dsw-button dsw-button-primary', onClick: () => {
          let downloaded = false
          try { downloaded = downloadText(bookExport.text, 'worldbook-' + String(bookExport.bookId).replace(/[^a-zA-Z0-9_-]/g, '_') + '-r' + bookExport.revision + '-' + bookExport.form + '.json', 'application/json;charset=utf-8') } catch { downloaded = false }
          setBookExport((previous) => ({ ...previous, note: t(downloaded ? 'worldbook.export.downloaded' : 'worldbook.export.manual') }))
        } }, t('worldbook.export.download')))),
    bookExport.note ? h('p', { className: 'dsw-note', role: 'status' }, bookExport.note) : null,
    h('button', { id: 'dsw-worldbook-export-close', type: 'button', className: 'dsw-button', onClick: closeBookExport }, t('common.close')))

  // Bumped after a binding write so both the list and the resolution re-read. A
  // counter rather than depending on the phase, which would re-trigger itself.
  const [bindingToken, setBindingToken] = React.useState(0)
  // ---- book-level operations ----------------------------------------------
  //
  // Import, create, delete and a manual derived-entry refresh. All four were
  // implemented on the Host and reachable from nothing: the library was
  // append-only from the command line, and an empty library was a dead end.
  const [newBookName, setNewBookName] = React.useState('')
  const [bookDialog,setBookDialog]=React.useState(null)
  const [bookQuery,setBookQuery]=React.useState('')
  const [bookFilter,setBookFilter]=React.useState('all')
  const [importBookText, setImportBookText] = React.useState('')
  const [importBookError, setImportBookError] = React.useState('')
  const [importBookBusy, setImportBookBusy] = React.useState(false)
  const importBookLock = React.useRef(false)
  const importBookSequence = React.useRef(0)
  const [bookWriteBusy, setBookWriteBusy] = React.useState(false)
  const bookWriteLock = React.useRef(false)
  const bookWriteSequence = React.useRef(0)
  const [refreshDerivedBusy, setRefreshDerivedBusy] = React.useState(false)
  const refreshDerivedLock = React.useRef(false)
  const refreshDerivedSeq = React.useRef(0)
  const [bookAction, setBookAction] = React.useState({ reason: '', note: '' })
  // ---- UI-05：两个删除的最终确认 ------------------------------------------
  //
  // 都只有一个 tick 的 state，因为对话框本身就是"要不要删"这个问题 —— 没有
  // 第三种状态需要表达。`deleting` 是**提交中**，它让确认按钮 busy 防重入。
  //
  // 每次提交都带一个**序号**：慢请求期间作者可以关掉对话框再打开一次（甚至删另一本
  // 书），而一个迟到的旧响应不得把新对话框关掉、也不得报一个已经过期的失败。
  const [bookToDelete, setBookToDelete] = React.useState(null)
  const [bookDeleting, setBookDeleting] = React.useState(false)
  const [bookDeleteError, setBookDeleteError] = React.useState('')
  const bookDeleteSeq = React.useRef(0)
  const bookDeleteLock = React.useRef(false)
  const [entryToDelete, setEntryToDelete] = React.useState(null)
  const [entryDeleting, setEntryDeleting] = React.useState(false)
  const [entryDeleteError, setEntryDeleteError] = React.useState('')
  const entryDeleteSeq = React.useRef(0)
  const entryDeleteLock = React.useRef(false)
  // ---- 从导入结果里学到的 raw-only 书（兼容层契约 WB-01 / WB-02）----
  //
  // `worldbook.import` 的投影**带** `rawOnly` / `activationSupported` / `convertible` /
  // `conversionGap`（`index.js:634-638`），但**列表**投影（`listWorldbooks`）不带 ——
  // 见 `worldbookLibraryStatus` 的说明。所以界面知道"这本书只能存档、不能激活"的
  // 唯一来源就是**它自己的那次导入**。
  //
  // 这份记录是 `bookId → conversionGap`。它的用途只有一个：激活测试的入口对这类书
  // 直接禁用，并说清为什么 —— 让作者按下按钮再看到一次失败，是让界面替他重跑一遍
  // 一件已经知道结果的事。
  const [rawOnlyBooks, setRawOnlyBooks] = React.useState({})
  React.useEffect(() => {
    importBookSequence.current += 1
    bookWriteSequence.current += 1
    importBookLock.current = false
    bookWriteLock.current = false
    setImportBookBusy(false)
    setBookWriteBusy(false)
    setImportBookText('')
    setImportBookError('')
    setNewBookName('')
    setBookDialog(null)
    setBookAction({ reason: '', note: '' })
    setRawOnlyBooks({})
    setImportOpen(false)
    return () => {
      importBookSequence.current += 1
      bookWriteSequence.current += 1
      importBookLock.current = false
      bookWriteLock.current = false
    }
  }, [wbRoot, data])
  const rememberRawOnly = (outcome) => {
    if (outcome.rawOnly !== true || typeof outcome.bookId !== 'string' || outcome.bookId === '') return
    setRawOnlyBooks((previous) => ({
      ...previous,
      [outcome.bookId]: typeof outcome.conversionGap === 'string' ? outcome.conversionGap : '',
    }))
  }
  // A counter that re-reads the library. The library lives one level up in
  // `WorkshopView`, so a write here has to ask the view to reload rather than
  // keeping a second copy that can disagree with it.
  const reloadLibrary = () => {
    if (typeof props.reloadWorldbooks === 'function') props.reloadWorldbooks()
  }
  const runBookWrite = (operation, note) => {
    if (bookWriteLock.current) return
    bookWriteLock.current = true
    const request = ++bookWriteSequence.current
    setBookWriteBusy(true)
    setBookAction({ reason: '', note: '' })
    Promise.resolve().then(operation).then((outcome) => {
      if (request !== bookWriteSequence.current) return
      if (!outcome.available) {
        setBookAction({ reason: outcome.reason, note: '' })
        return
      }
      setBookAction({ reason: '', note: note(outcome) })
      setNewBookName('')
      setBookDialog(null)
      if (outcome.bookId) props.setSelectedWorldbook({ bookId: outcome.bookId, revision: outcome.revision })
      reloadLibrary()
    }, (error) => {
      if (request === bookWriteSequence.current) setBookAction({ reason: String(error?.message ?? error), note: '' })
    }).finally(() => {
      if (request === bookWriteSequence.current) { bookWriteLock.current = false; setBookWriteBusy(false) }
    })
  }
  const createBookNow = () => {
    if (typeof data.createWorldbook !== 'function' || !newBookName.trim()) return
    runBookWrite(() => data.createWorldbook(wbRoot, newBookName.trim()),
      (outcome) => fill(t('worldbook.bookCreated'), { n: outcome.revision }))
  }
  const copyBookNow = () => {
    if (selected === null || typeof data.copyWorldbook !== 'function') return
    runBookWrite(() => data.copyWorldbook(wbRoot, selected.bookId, newBookName.trim() === '' ? undefined : fill(t('worldbook.copyName'), { n: newBookName.trim() })),
      (outcome) => fill(t('worldbook.bookCopied'), { n: outcome.entryCount }))
  }
  /**
   * UI-05：删除整本书 ——**先问，再删**。
   *
   * 它原来是一个直接调 Host 的按钮：点下去，书就没了。存在修订记录不等于用户能方便
   * 撤销，而"删除整本世界书"是一次会带走全部条目的操作。所以这里分成两个函数：
   * 打开对话框（零 RPC）与确认之后的一次提交。
   *
   * @returns {Promise<{ok: boolean, reason: string}>} the outcome, so the dialog knows whether to close.
   */
  const deleteBookNow = (bookId) => {
    if (typeof data.deleteWorldbook !== 'function') {
      return Promise.resolve({ ok: false, reason: '' })
    }
    const requestId = bookDeleteSeq.current
    return Promise.resolve().then(() => data.deleteWorldbook(wbRoot, bookId)).then((outcome) => {
      // 旧响应不得改变新对话框：作者可以在慢请求期间关掉再打开一次。
      if (bookDeleteSeq.current !== requestId) return { ok: false, reason: '' }
      if (!outcome.available) {
        // 失败**留在对话框里**并说明原因：关掉它会让作者以为这次删除成功了。
        return { ok: false, reason: outcome.reason }
      }
      // The selection has to be cleared with the book: a selection pointing at a
      // deleted book makes every pane downstream read a record that is gone.
      setBookAction({ reason: '', note: t('worldbook.bookDeleted').replace('{n}', String(outcome.removed)) })
      props.setSelectedWorldbook(null)
      setBindingToken(token=>token+1)
      reloadLibrary()
      return { ok: true, reason: '' }
    })
  }
  const refreshDerivedNow = () => {
    if (selected === null || refreshDerivedLock.current || typeof data.refreshDerivedEntries !== 'function') return
    refreshDerivedLock.current = true
    const request = ++refreshDerivedSeq.current
    const bookId = selected.bookId
    const requestRoot = wbRoot
    setRefreshDerivedBusy(true)
    Promise.resolve().then(() => data.refreshDerivedEntries(requestRoot, bookId)).then((outcome) => {
      if (request !== refreshDerivedSeq.current) return
      if (!outcome.available) {
        setBookAction({ reason: outcome.reason, note: '' })
        if (outcome.refreshed > 0 && Number.isInteger(outcome.revision) && outcome.revision > 0) {
          props.setSelectedWorldbook({ bookId, revision: outcome.revision })
          setReloadToken((token) => token + 1)
          reloadLibrary()
        }
        return
      }
      setBookAction({
        reason: '',
        // `stale` and `refreshed` are different numbers and both matter: an entry
        // can be stale and fail to rebuild, which is a fact about the run.
        note: t('worldbook.refreshed').replace('{n}', String(outcome.refreshed)).replace('{s}', String(outcome.stale)),
      })
      if (Number.isInteger(outcome.revision)) props.setSelectedWorldbook({ bookId, revision: outcome.revision })
      setReloadToken((token) => token + 1)
      reloadLibrary()
    }, (error) => {
      if (request === refreshDerivedSeq.current) {
        setBookAction({ reason: String(error?.message ?? error), note: '' })
      }
    }).finally(() => {
      if (request === refreshDerivedSeq.current) {
        refreshDerivedLock.current = false
        setRefreshDerivedBusy(false)
      }
    })
  }
  const importBookNow = () => {
    if (importBookLock.current || typeof data.importWorldbook !== 'function') return Promise.resolve(false)
    let parsed
    try {
      parsed = JSON.parse(importBookText.replace(/^\uFEFF/, ''))
    } catch (error) {
      // The parser's own message: a JSON typo is the likeliest reason an import
      // fails, and "invalid JSON" without the position is useless.
      setImportBookError(t('worldbook.importBadJson').replace('{m}', String(error?.message ?? error)))
      return Promise.resolve(false)
    }
    importBookLock.current = true
    const request = ++importBookSequence.current
    setImportBookBusy(true)
    setImportBookError('')
    return Promise.resolve().then(() => data.importWorldbook(wbRoot, {
      json: parsed,
      rawText: importBookText,
      sourceName: t('worldbook.importSourceName'),
    })).then((outcome) => {
      if (request !== importBookSequence.current) return false
      if (!outcome.available) {
        setImportBookError(outcome.reason || t('worldbook.importFailed'))
        return false
      }
      setBookAction({ reason: '', note: worldbookImportNote(outcome, t) })
      // 记住这次导入的 raw-only 判定：激活测试的入口要据此禁用（见 `rawOnlyBooks`）。
      rememberRawOnly(outcome)
      if (outcome.bookId) props.setSelectedWorldbook({ bookId: outcome.bookId, revision: outcome.revision })
      setImportBookText('')
      setImportBookError('')
      setImportOpen(false)
      reloadLibrary()
      return true
    }).catch((error) => {
      if (request !== importBookSequence.current) return false
      setImportBookError(String(error?.message ?? error))
      return false
    }).finally(() => {
      if (request === importBookSequence.current) { importBookLock.current = false; setImportBookBusy(false) }
    })
  }
  /**
   * UI-05：删除**一个条目** —— 同样的两步。
   *
   * 条目比书轻，但它是作者写的内容，而且删除落成一个新修订（不是从历史里抹掉）这件事
   * 作者看不到。所以问一次，把那句话讲清楚。
   *
   * @returns {Promise<{ok: boolean, reason: string}>} the outcome.
   */
  const deleteEntryNow = () => {
    if (selectedEntry === '' || typeof data.deleteWorldbookEntry !== 'function') {
      return Promise.resolve({ ok: false, reason: '' })
    }
    const requestId = entryDeleteSeq.current
    return Promise.resolve().then(() => data.deleteWorldbookEntry(root, { bookId: selectedBookId, entryKey: selectedEntry,expectedRevision:entryToDelete?.revision??entryTable.revision })).then((outcome) => {
      if (entryDeleteSeq.current !== requestId) return { ok: false, reason: '' }
      if (!outcome.available) return { ok: false, reason: outcome.reason }
      cacheEntryDraft(selectedEntry,null)
      setWriteState({ phase: 'idle', reason: '', note: t('worldbook.deletedEntry') })
      setSelectedEntry(null)
      setEntryDraft(null)
      setReloadToken((token) => token + 1)
      return { ok: true, reason: '' }
    })
  }
  React.useEffect(() => {
    if (wbRoot === '' || !data.available) return undefined
    let cancelled = false
    setBindings((previous) => ({ ...previous, phase: 'loading' }))
    Promise.all([
      typeof data.listWorldbookBindings === 'function'
        ? data.listWorldbookBindings(wbRoot)
        : Promise.resolve({ available: false, bindings: [], scopes: [], reason: '' }),
      typeof data.resolveBoundBooks === 'function'
        ? data.resolveBoundBooks(wbRoot, { volume: props.volume })
        : Promise.resolve({ available: false, books: [], sources: [], missing: [], reason: '' }),
    ]).then(([listed, resolved]) => {
      if (cancelled) return
      setBindings({
        phase: 'done',
        available: listed.available,
        items: listed.bindings,
        scopes: listed.scopes,
        reason: listed.reason,
        note: '',
      })
      setResolution({
        phase: 'done',
        available: resolved.available,
        books: resolved.books,
        sources: resolved.sources,
        missing: resolved.missing,
        reason: resolved.reason,
      })
    }, (error) => {
      if (cancelled) return
      const reason = String(error?.message ?? error)
      setBindings({ phase: 'done', available: false, items: [], scopes: [], reason, note: '' })
      setResolution({ phase: 'done', available: false, books: [], sources: [], missing: [], reason })
    })
    return () => { cancelled = true }
  }, [data, wbRoot, data.available, props.volume, bindingToken])
  const writeBinding = (bookId, bind, scope = bindingScope, key = bindingKey) => {
    // 入口短路（C-02 第 2 条）。它必须在这里，不能只在按钮上：`disabled` 挡不住
    // 一次已经发出、或绕过按钮直接调用的事件。
    if (bindingLock.current) return
    if (typeof data.setWorldbookBinding !== 'function') return
    bindingLock.current = true
    const seq = ++bindingSeq.current
    setBindingBusy(true)
    Promise.resolve().then(() => data.setWorldbookBinding(wbRoot, { scope, key, bookId, bind })).then((outcome) => {
      // 只有最新那次请求能写状态：乱序返回时，旧响应不得把界面掀回旧值。
      if (seq !== bindingSeq.current) return
      setBindings((previous) => ({
        ...previous,
        items: outcome.available ? outcome.bindings : previous.items,
        reason: outcome.available ? '' : outcome.reason,
        note: outcome.available ? t('worldbook.bindingSaved') : '',
      }))
      // Re-read the resolution too: the whole point of the panel is which books a
      // generation would use, and that answer changed.
      if (outcome.available) setBindingToken((token) => token + 1)
    }, (error) => {
      // 被拒绝的写入也要说话，而且要说**人话**：一个静默失败的绑定按钮比一个报错的
      // 更坏 —— 作者会以为书已经绑上了。`bindings.reason` 就是这块面板的报错位。
      if (seq !== bindingSeq.current) return
      setBindings((previous) => ({
        ...previous,
        reason: t('common.actionFailed').replace('{reason}', String(error?.message ?? error)),
        note: '',
      }))
    }).finally(() => {
      // 释放条件带序号：一次**过期**请求的结束不得把锁打开，否则最新那次还在飞的时候
      // 按钮已经可以再点一次，忙锁就白设了。
      if (seq === bindingSeq.current) {
        bindingLock.current = false
        setBindingBusy(false)
      }
    })
  }
  const reloadClock = () => {
    if (typeof data.worldbookState !== 'function') return
    setClock((previous) => ({ ...previous, phase: 'loading' }))
    data.worldbookState(wbRoot, 'adopted_chapter_step').then((outcome) => {
      setClock({
        phase: 'done',
        available: outcome.available,
        state: outcome.state,
        reason: outcome.reason,
        note: '',
      })
    }, (error) => {
      setClock({ phase: 'done', available: false, state: null, reason: String(error?.message ?? error), note: '' })
    })
  }
  React.useEffect(() => {
    if (tab !== 'clock' || wbRoot === '' || !data.available) return undefined
    reloadClock()
    return undefined
  }, [tab, wbRoot, data.available])
  const writeEffects = (commit) => {
    // 提交与丢弃共用 `effectsBusy` / `effectsSeq`：见状态声明处的说明。
    if (effectsBusy) return
    const call = commit ? data.commitWorldbookEffects : data.discardWorldbookEffects
    if (typeof call !== 'function') return
    const seq = ++effectsSeq.current
    setEffectsBusy(true)
    call(wbRoot, { recordId: clock.state?.pending?.recordId, advance: commit ? 1 : 0 }).then((outcome) => {
      if (seq !== effectsSeq.current) return
      setClock((previous) => ({
        ...previous,
        reason: outcome.available ? '' : outcome.reason,
        note: outcome.available
          ? (commit ? t('worldbook.effectsCommitted').replace('{n}', String(outcome.ops)) : t('worldbook.effectsDiscarded').replace('{n}', String(outcome.ops)))
          : '',
        phase: 'loading',
      }))
    }, (error) => {
      // 失败要说出来，而且**不能清掉 `pending`**：`clock` 的 `state` 一个字段都不动，
      // 所以那笔待结算的效果还在，作者可以重试。一个把 `pending` 清掉的失败分支会
      // 让"刚才那批改动"凭空消失。
      if (seq !== effectsSeq.current) return
      setClock((previous) => ({
        ...previous,
        reason: t('common.actionFailed').replace('{reason}', String(error?.message ?? error)),
        note: '',
      }))
    }).finally(() => {
      if (seq === effectsSeq.current) setEffectsBusy(false)
    })
  }
  // The book list, and the actions that manage it.
  //
  // The actions render even when the library is **empty**, because an empty
  // library used to be a dead end: the pane returned an empty state and there was
  // no way to create the first book. `importWorldbook` and `createWorldbook` had
  // been implemented and reachable from nothing.
  // 左侧**只放**书列表与 新建 / 导入 (§5.4 世界书：「左侧仅书列表及新增/导入按钮」).
  // Declared **before** `booksPane` builds it: the pane's import button reads this
  // flag, and a `const` used earlier in the same function scope is a temporal dead
  // zone error, not an `undefined` — it throws during render.
  const [importOpen, setImportOpen] = React.useState(false)
    //
    // It used to also hold 复制 / 删除 / 刷新派生 and the import textarea, so the first
    // thing an author saw on this screen was a paste-JSON box — the plan's own
    // headline complaint, 「导入表单和批量操作占据首屏」. The three book-level actions
    // moved to the toolbar above the entry list, where they act on the book being
    // shown; the import textarea moved into a dialog.
  const projectBooks=new Set(bindings.items.filter(binding=>binding.scope==='project').map(binding=>binding.bookId))
  const libraryBooks=library.items.filter(book=>(bookFilter!=='enabled'||projectBooks.has(book.bookId))&&(!bookQuery.trim()||String(book.sourceName??book.name??'').toLocaleLowerCase().includes(bookQuery.trim().toLocaleLowerCase())))
  const booksPane=h('aside',{className:'dsw-lore-library'},
    h('header',{className:'dsw-lore-library-head'},h('div',null,h('small',{className:'dsw-v3-eyebrow'},t('v2.loreLibrary')),h('h3',null,t('worldbook.books'))),h('span',{className:'dsw-v2-tag'},String(library.items.length))),
    h('div',{className:'dsw-lore-library-actions'},h('button',{type:'button',className:'dsw-button dsw-button-primary',disabled:bookWriteBusy||importBookBusy||!wbRoot,onClick:()=>{if(!bookWriteLock.current){setImportBookError('');setImportOpen(true)}}},t('worldbook.importAction')),h('button',{type:'button',className:'dsw-button',disabled:bookWriteBusy||importBookBusy||!wbRoot,onClick:()=>{setNewBookName('');setBookDialog('create')}},t('worldbook.createBook'))),
    h('label',{className:'dsw-lore-search'},h('span',null,t('v2.loreSearchBooks')),h('input',{type:'search',className:'dsw-input',value:bookQuery,onChange:e=>setBookQuery(e.target.value),placeholder:t('v2.loreSearchBooks')})),
    h('div',{className:'dsw-lore-library-filter'},h('button',{type:'button',className:'dsw-button','aria-pressed':bookFilter==='all',onClick:()=>setBookFilter('all')},t('v2.loreAllBooks')),h('button',{type:'button',className:'dsw-button','aria-pressed':bookFilter==='enabled',onClick:()=>setBookFilter('enabled')},t('v2.loreEnabledBooks'))),
    library.phase==='loading'||library.phase==='idle'?h(Skeleton,{t,lines:4}):!library.available?h(EmptyState,{t,reason:library.reason,emptyKey:'worldbook.noBook'}):
    h('div',{className:'dsw-lore-books'},libraryBooks.map(book=>{
      const enabled=projectBooks.has(book.bookId),blocked=book.rawOnly===true||book.activationSupported===false||Object.hasOwn(rawOnlyBooks,book.bookId)
      return h('article',{key:book.bookId,className:'dsw-lore-book','data-selected':selected?.bookId===book.bookId},
        h('button',{type:'button',className:'dsw-lore-book-open',disabled:bookWriteBusy||entryWriteLock.current,'aria-pressed':selected?.bookId===book.bookId,onClick:()=>props.setSelectedWorldbook({bookId:book.bookId,revision:book.revision})},h('span',{className:'dsw-lore-book-mark','aria-hidden':true},'▤'),h('span',null,h('strong',null,book.sourceName||book.name),h('small',null,String(book.entryCount??0)+' · '+t('worldbook.entries')),)),
        worldbookLibraryStatus(book,t)?h('details',{className:'dsw-lore-book-health',open:book.rawOnly===true||book.activationSupported===false||book.unreadable===true},h('summary',null,t('v2.loreCompatibility')),worldbookLibraryStatus(book,t)):null,
        h('label',{className:'dsw-lore-book-enable',htmlFor:'dsw-lore-enable-'+book.bookId},h('input',{id:'dsw-lore-enable-'+book.bookId,type:'checkbox',checked:enabled,disabled:bindingBusy||bindings.phase!=='done'||!bindings.available||blocked&&!enabled,onChange:e=>writeBinding(book.bookId,e.target.checked,'project','')}),h('span',null,t(enabled?'v2.loreEnabled':'v2.loreEnableProject'))))
    })),
    library.available&&!libraryBooks.length?h('p',{className:'dsw-muted'},t(library.items.length?'worldbook.searchNone':'v2.loreNoBooks')):null,
    h('p',{className:'dsw-lore-library-note'},t('v2.loreImportNotEnabled')),
    bindings.reason?h('p',{className:'dsw-note dsw-note-warn',role:'alert'},bindings.reason):null,
    bindings.note?h('p',{className:'dsw-note dsw-note-ok',role:'status'},bindings.note):null,
    bookAction.reason?h('p',{className:'dsw-note dsw-note-warn',role:'alert'},bookAction.reason):null,
    bookAction.note?h('p',{className:'dsw-note dsw-note-ok',role:'status'},bookAction.note):null)
  const bookNameDialog=!bookDialog?null:h(Dialog,{id:'dsw-worldbook-name-dialog',size:'compact',t,title:t(bookDialog==='create'?'worldbook.createBook':'worldbook.copyBook'),closeDisabled:bookWriteBusy,onClose:()=>{if(!bookWriteBusy)setBookDialog(null)}},
    h('p',{className:'dsw-muted'},t('v2.loreNewBookHint')),
    h(Field,{id:'dsw-worldbook-new-book-name',label:t('worldbook.newBookName')},h('input',{id:'dsw-worldbook-new-book-name',className:'dsw-input',value:newBookName,disabled:bookWriteBusy,onChange:e=>setNewBookName(e.target.value),placeholder:t('worldbook.newBookNamePlaceholder')})),
    h('div',{className:'dsw-actions'},h('button',{type:'button',className:'dsw-button',disabled:bookWriteBusy,onClick:()=>setBookDialog(null)},t('common.cancel')),h('button',{type:'button',className:'dsw-button dsw-button-primary',disabled:bookWriteBusy||!newBookName.trim(),onClick:()=>bookDialog==='create'?createBookNow():copyBookNow()},t(bookDialog==='create'?'worldbook.createBook':'worldbook.copyBook'))),bookAction.reason?h('p',{className:'dsw-note dsw-note-warn',role:'alert'},bookAction.reason):null)
  // The import dialog. It is rendered from the left pane's own tree, so it lives
  // beside the button that opens it rather than at the end of the screen.
  const importDialog = importOpen !== true
    ? null
    : h(Dialog, {
      key: 'import-dialog',
      t,
      // C-05：导入编辑器要整块工作面（`.dsw-dialog-input` 的 `min-height:12rem` 与可用宽度
      // 都靠它），所以这一档显式要 `wide`；确认框留在默认的 `compact`。
      size: 'wide',
      id: 'dsw-worldbook-import',
      title: t('worldbook.importBook'),
      closeDisabled:importBookBusy,
      onClose: () => { if (!importBookLock.current) setImportOpen(false) },
    },
      h(WorldbookBatchImport,{t,data,root:wbRoot,lock:importBookLock,onBusyChange:setImportBookBusy,onImported:(results,complete)=>{for(const r of results)rememberRawOnly(r);const last=results.at(-1);if(last?.bookId)props.setSelectedWorldbook({bookId:last.bookId,revision:last.revision});reloadLibrary();if(complete)setImportOpen(false)}}),
      h('details', { className: 'dsw-details' }, h('summary', null, t('files.advanced')),
      h('p', { className: 'dsw-muted' }, t('worldbook.importHint')),
      // UI-06：导入框原来**没有任何可见标签**（只有 `aria-label` 和一行提示），所以鼠标用户
      // 看不到"这个框是干什么的"。这里补一个真实 `<label for>`，并且它同时是对话框里
      // **第一个可聚焦字段**（UI-05 的初始焦点就落在这里）。
      h(Field, { id: 'dsw-worldbook-import-text', label: t('worldbook.importBook') },
        h('textarea', {
          id: 'dsw-worldbook-import-text',
          className: 'dsw-input dsw-dialog-input',
          value: importBookText,
          placeholder: t('worldbook.importBookPlaceholder'),
          disabled: importBookBusy,
          onChange: (event) => { setImportBookText(event.target.value); setImportBookError('') },
        })),
      importBookError === '' ? null : h('p', { className: 'dsw-note dsw-note-warn', role: 'alert' }, importBookError),
      h('div', { className: 'dsw-actions' },
        h('button', {
          type: 'button',
          className: 'dsw-button dsw-button-primary',
          disabled: importBookText.trim() === '' || importBookBusy,
          onClick: () => importBookNow(),
        }, importBookBusy ? t('worldbook.importing') : t('worldbook.importAction')),
        h('button', {
          type: 'button',
          className: 'dsw-button',
          disabled: importBookBusy,
          onClick: () => { if(!importBookLock.current)setImportOpen(false) },
        }, t('common.cancel')))))
  // ---- UI-05：删除整本书的确认框 ------------------------------------------
  //
  // 布局上它是导入框的**兄弟**，理由与那边一样：模态框在 split 里的位置不该有意义。
  //
  // 三条要点都落在这里：展示**对象名称与影响**（书名 + 条目数）、默认焦点在取消
  // （`Dialog` 的初始焦点落在对话框正文里**第一个**可聚焦元素上，所以取消排在最前）、
  // 成功后刷新 selection；取消时**零 RPC**（这个函数只是把 state 清掉）。
  const bookDeleteDialog = bookToDelete === null
    ? null
    : h(Dialog, {
      key: 'book-delete-dialog',
      t,
      // C-05：破坏性确认走 `compact` —— 两段话 + 两颗按钮不该铺满整个遮罩宽度，
      // 那正是把「删除」稀释成一排按钮里普通一颗的原因。
      size: 'compact',
      id: 'dsw-worldbook-delete-book',
      closeDisabled: bookDeleting,
      title: t('worldbook.deleteBook'),
      onClose: () => {
        if (bookDeleting) return
        setBookDeleteError('')
        setBookToDelete(null)
      },
    },
      h('p', null, fill(t('worldbook.deleteBookAsk'), { name: bookToDelete.name })),
      // **影响**：删掉的不是一行标题，而是这本书的全部条目与修订。把它说成一个数字
      // 比说一句"无法撤销"更有用 —— 作者据此判断要不要先复制一份。
      h('p', { className: 'dsw-muted' }, fill(t('worldbook.deleteBookEffect'), {
        n: String(bookToDelete.entryCount),
      })),
      h('div', { className: 'dsw-actions' },
        // 取消在最前，因此它是打开时拿到焦点的那个 —— 「默认焦点在取消」。
        h('button', {
          type: 'button',
          className: 'dsw-button',
          disabled: bookDeleting,
          onClick: () => { setBookDeleteError(''); setBookToDelete(null) },
        }, t('common.cancel')),
        h('button', {
          type: 'button',
          className: 'dsw-button dsw-button-danger',
          disabled: bookDeleting,
          'aria-busy': bookDeleting ? 'true' : undefined,
          onClick: () => {
            // 入口短路：`disabled` 挡不住同一帧里的第二次进入或一次程序化触发，
            // 而"一次提交"是这条验收的一句话。
            if (bookDeleteLock.current) return
            bookDeleteLock.current = true
            const requestId = ++bookDeleteSeq.current
            setBookDeleteError('')
            setBookDeleting(true)
            void deleteBookNow(bookToDelete.bookId).then((result) => {
              if (requestId !== bookDeleteSeq.current) return
              setBookDeleting(false)
              if (result.ok) {
                // 成功后**关掉对话框并刷新 selection**（`deleteBookNow` 已经清掉
                // 指向这本书的选择，这里只负责收尾界面）。
                setBookToDelete(null)
                return
              }
              // 失败**留在对话框里**并显示原因：关掉它会让作者以为删成功了，
              // 而"失败不清空原数据"正是这条验收的最后一句。
              setBookDeleteError(result.reason === '' ? t('worldbook.deleteFailed') : result.reason)
            }).catch((error) => {
              if (requestId === bookDeleteSeq.current) {
                setBookDeleting(false)
                setBookDeleteError(String(error?.message ?? error))
              }
            }).finally(() => {
              if (requestId === bookDeleteSeq.current) bookDeleteLock.current = false
            })
          },
        }, t(bookDeleting ? 'common.working' : 'worldbook.deleteBookConfirm'))),
      // C-05：失败原因紧贴**按钮那一行**之下（`.dsw-dialog-body` 的最后一个子节点，就在
      // `.dsw-actions` 后面）。放在对话框顶部的话，作者按下「删除」之后目光停在按钮上，
      // 而"为什么没删掉"出现在视线之外 —— 那等于没说。`role="alert"` 让读屏也会念出来。
      bookDeleteError === '' ? null : h('p', {
        className: 'dsw-note dsw-note-warn',
        role: 'alert',
        key: 'book-delete-error',
      }, bookDeleteError))
  // ---- UI-05：删除一个条目的确认框 ----------------------------------------
  const entryDeleteDialog = entryToDelete === null
    ? null
    : h(Dialog, {
      key: 'entry-delete-dialog',
      t,
      // C-05：与世界书的书级删除同形 —— 破坏性确认一律 `compact`。
      size: 'compact',
      id: 'dsw-worldbook-delete-entry',
      closeDisabled: entryDeleting,
      title: t('worldbook.deleteEntry'),
      onClose: () => {
        if (entryDeleting) return
        setEntryDeleteError('')
        setEntryToDelete(null)
      },
    },
      h('p', null, fill(t('worldbook.deleteEntryAsk'), { name: entryToDelete.label })),
      h('p', { className: 'dsw-muted' }, t('worldbook.deleteEntryEffect')),
      h('div', { className: 'dsw-actions' },
        h('button', {
          type: 'button',
          className: 'dsw-button',
          disabled: entryDeleting,
          onClick: () => { setEntryDeleteError(''); setEntryToDelete(null) },
        }, t('common.cancel')),
        h('button', {
          type: 'button',
          className: 'dsw-button dsw-button-danger',
          disabled: entryDeleting,
          'aria-busy': entryDeleting ? 'true' : undefined,
          onClick: () => {
            if (entryDeleteLock.current) return
            entryDeleteLock.current = true
            const requestId = ++entryDeleteSeq.current
            setEntryDeleteError('')
            setEntryDeleting(true)
            void deleteEntryNow().then((result) => {
              if (requestId !== entryDeleteSeq.current) return
              setEntryDeleting(false)
              if (result.ok) {
                setEntryToDelete(null)
                return
              }
              setEntryDeleteError(result.reason === '' ? t('worldbook.deleteFailed') : result.reason)
            }).catch((error) => {
              if (requestId === entryDeleteSeq.current) {
                setEntryDeleting(false)
                setEntryDeleteError(String(error?.message ?? error))
              }
            }).finally(() => {
              if (requestId === entryDeleteSeq.current) entryDeleteLock.current = false
            })
          },
        }, t(entryDeleting ? 'common.working' : 'worldbook.deleteEntryConfirm'))),
      // C-05：同书级删除 —— 失败原因在**按钮行之下**，不在对话框顶部。
      entryDeleteError === '' ? null : h('p', {
        className: 'dsw-note dsw-note-warn',
        role: 'alert',
        key: 'entry-delete-error',
      }, entryDeleteError))
  // The book-level actions, above the entry list they act on. 复制 / 删除 / 刷新派生 are
  // about the book being shown, and the book being shown is chosen by the centre
  // pane's content — putting them here is what let the left column become a list.
  const bookTools = h('div', { className: 'dsw-actions', key: 'book-tools' },
    ...['raw', 'normalized'].map((form) => h('button', {
      key: 'export-' + form, id: 'dsw-worldbook-export-' + form, type: 'button', className: 'dsw-button',
      disabled: selected === null || bookExport.phase === 'loading' || typeof data.exportWorldbook !== 'function',
      onClick: () => runBookExport(form),
    }, t(form === 'raw' ? 'worldbook.export.raw' : 'worldbook.export.normalized'))),
    h('button', {
      type: 'button',
      className: 'dsw-button',
      disabled: selected === null || bookWriteBusy,
      onClick: () => {setNewBookName((library.items.find(book=>book.bookId===selected?.bookId)?.sourceName||'')+' '+t('v2.loreCopySuffix'));setBookDialog('copy')},
    }, t('worldbook.copyBook')),
    h('button', {
      type: 'button',
      className: 'dsw-button',
      disabled: selected === null,
      // UI-05：打开对话框，**不**调 Host —— 取消路径必须是零 RPC，而"点一下就删"
      // 正是这条验收要挡的那件事。书名与条目数在这一刻抓下来，因为慢请求之后
      // `selected` 可能已经指向另一本书了。
      onClick: () => {
        if (selected === null) return
        setBookDeleteError('')
        setBookToDelete({
          bookId: selected.bookId,
          name: String(library.items.find((item) => item.bookId === selected.bookId)?.sourceName ?? selected.bookId),
          entryCount: Number(library.items.find((item) => item.bookId === selected.bookId)?.entryCount ?? 0),
        })
      },
    }, t('worldbook.deleteBook')),
    h('button', {
      type: 'button',
      className: 'dsw-button',
      disabled: selected === null || refreshDerivedBusy,
      'aria-busy': refreshDerivedBusy ? 'true' : undefined,
      onClick: () => { refreshDerivedNow() },
    }, t(refreshDerivedBusy ? 'common.working' : 'worldbook.refreshDerived')))
  // The entry table for the selected book. The editor pane used to be a
  // hardcoded "not wired up" note because there was no way to read a book's
  // entries, let alone write one; both ends exist now.
  const [entryTable, setEntryTable] = React.useState({ phase: 'idle', available: false, items: [], total: 0, revision: 0, reason: '' })
  const [selectedEntry, setSelectedEntry] = React.useState(null)
  const [entryDraft, setEntryDraft] = React.useState(null)
  const entryDraftRef=React.useRef(null);entryDraftRef.current=entryDraft
  const [entryDialogOpen,setEntryDialogOpen]=React.useState(false)
  const [entryEditing,setEntryEditing]=React.useState(false)
  const [entryReview,setEntryReview]=React.useState(false)
  const [expandedGroups, writeExpandedGroups] = useScreenState(props.screenState, 'worldbookExpandedGroups')
  const [groupsTouched,writeGroupsTouched]=useScreenState(props.screenState,'worldbookGroupsTouched')
  const WorldbookMarkdown=createMarkdownRenderer(h)
  const entryDraftCache=React.useRef(new Map(Object.entries(props.screenState?.get('worldbookEntryDrafts')??{})))
  const cacheEntryDraft=(id,draft)=>{const key=root+':'+selectedBookId+':'+id;if(draft)entryDraftCache.current.set(key,draft);else entryDraftCache.current.delete(key);while(entryDraftCache.current.size>128)entryDraftCache.current.delete(entryDraftCache.current.keys().next().value);props.screenState?.set('worldbookEntryDrafts',Object.fromEntries(entryDraftCache.current))}
  const openEntry=id=>{
    if(entryWriteLock.current)return
    if(selectedEntry!==null&&entryDraft)entryDraftCache.current.set(`${root}:${selectedBookId}:${selectedEntry}`,entryDraft)
    setEntryDraft(entryDraftCache.current.get(`${root}:${selectedBookId}:${id}`)??null)
    setSelectedEntry(id);setEntryEditing(false);setEntryReview(false);setEntryDialogOpen(true)
  }
  const entryWriteSequence = React.useRef(0)
  // ---- entry search and batch ---------------------------------------------
  //
  // The entry table was a flat list of every entry in the book, and a change that
  // applies to many entries had to be made one at a time — twenty edits would leave
  // twenty revisions for one intention.
  const [entryQuery, setEntryQuery] = React.useState('')
  const [entryFilter,setEntryFilter]=React.useState('all')
  const [entrySort,setEntrySort]=React.useState('source')
  const [batchKeys, setBatchKeys] = React.useState([])
  const [batchField, setBatchField] = React.useState('order')
  const [batchValue, setBatchValue] = React.useState('')
  const [batchState, setBatchState] = React.useState({ reason: '', note: '', running: false })
  const batchLock = React.useRef(false)
  const batchSeq = React.useRef(0)
  // The entries the search leaves visible. Matching the **key, comment and content**
  // rather than the rendered label: the label is truncated for display, so searching
  // it would miss an entry whose match is past the truncation point.
  const visibleEntries = entryTable.items.filter((entry) => {
    if(entryFilter==='enabled'&&entry.disable||entryFilter==='disabled'&&!entry.disable||entryFilter==='constant'&&(!entry.constant||entry.disable))return false
    const needle = entryQuery.trim().toLowerCase()
    if (needle === '') return true
    const haystack = [
      ...(Array.isArray(entry.key) ? entry.key : []),...(Array.isArray(entry.keysecondary)?entry.keysecondary:[]),
      String(entry.comment ?? ''),
      String(entry.content ?? ''),
    ].join('\n').toLowerCase()
    return haystack.includes(needle)
  }).sort((a,b)=>entrySort==='priority'?(Number(b.order)||0)-(Number(a.order)||0):entrySort==='name'?String(a.comment??'').localeCompare(String(b.comment??'')):entrySort==='source'?(Number(a.displayIndex)||0)-(Number(b.displayIndex)||0):0)
  // 批量变更有**预览** (§5.4 世界书 验收：「批量变更有预览/撤销策略」).
  //
  // There is no undo to offer: the Host has no revert for a world-book revision —
  // `rollbackSubmission` is about chapter submissions, and the store's own model is
  // that an edit lands as a new revision rather than as something to be taken back.
  // So the half that *can* be delivered is the one that matters more: see exactly
  // what will change, on which entries, **before** it changes. That is why the apply
  // button is behind a preview rather than beside it.
  const [batchPreview, setBatchPreview] = React.useState(null)
  /**
   * The value the batch would write, coerced once.
   *
   * Both the preview and the write call this. Computing it twice is how a preview
   * comes to show `3` while the write stores `"3"` — the preview would then be a
   * description of a different operation than the one it is previewing.
   *
   * An empty field means "remove it", which is the Host's own convention for a
   * removal — the same one the sampling form uses.
   *
   * @returns {unknown} the coerced value.
   */
  const batchValueOf = () => {
    const raw = batchValue.trim()
    if (raw === '') return null
    if (batchField === 'key' || batchField === 'keysecondary') {
      return raw.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    }
    if (['position', 'depth', 'order', 'role', 'probability', 'sticky', 'cooldown', 'delay', 'scanDepth', 'selectiveLogic'].includes(batchField)) {
      return Number(raw)
    }
    if (raw === 'true') return true
    if (raw === 'false') return false
    return raw
  }
  /**
   * The entries the batch would touch, and what each one would become.
   *
   * Matched through `entryIdentityOf`, the same identity the checkbox column uses —
   * a preview built from a second notion of "which entry is this" could list rows the
   * write will not touch.
   *
   * @returns {{label: string, before: string, after: string}[]} one row per entry.
   */
  const batchPreviewRows = () => {
    const value = batchValueOf()
    const render = (raw) => {
      if (raw === undefined || raw === null) return t('worldbook.batchRemoved')
      if (Array.isArray(raw)) return raw.join(' / ')
      return String(raw)
    }
    return entryTable.items
      .filter((entry) => batchKeys.includes(entryIdentityOf(entry)))
      .map((entry) => ({
        label: entryIdentityOf(entry),
        before: render(entry[batchField]),
        after: render(value),
      }))
  }
  const runBatch = () => {
    if (batchKeys.length === 0 || typeof data.batchEditWorldbookEntries !== 'function') return
    if (batchLock.current) return
    // The write only runs from a preview. A caller that reaches here without one is
    // not a path the interface offers, and refusing is cheaper than reasoning about
    // whether it is safe.
    if (batchPreview === null) return
    const preview = batchPreview
    if (selectedBookId !== preview.bookId || root !== preview.root || entryTable.revision !== preview.revision) {
      setBatchState({ reason: t('worldbook.previewStale'), note: '', running: false })
      setBatchPreview(null)
      return
    }
    batchLock.current = true
    const request = ++batchSeq.current
    setBatchState({ reason: '', note: '', running: true })
    Promise.resolve().then(() => data.batchEditWorldbookEntries(preview.root, {
      bookId: preview.bookId,
      entryKeys: [...preview.entryKeys],
      fields: { [preview.field]: preview.value },
      expectedRevision: preview.revision,
    })).then((outcome) => {
      if (request !== batchSeq.current) return
      if (!outcome.available) {
        setBatchState({ reason: outcome.reason, note: '', running: false })
        if (Number.isInteger(outcome.revision) && outcome.revision > preview.revision) {
          // A Host revision conflict is the authoritative signal that the
          // preview is stale. Reload the table and require a fresh preview.
          setBatchPreview(null)
          props.setSelectedWorldbook({ bookId: preview.bookId, revision: outcome.revision })
          setReloadToken((token) => token + 1)
        }
        return
      }
      setBatchState({
        reason: '',
        // `skipped` is reported rather than folded into the count: an entry key that
        // no longer exists is a fact about the batch the author needs.
        note: t('worldbook.batchDone').replace('{n}', String(outcome.changed)).replace('{r}', String(outcome.revision))
          + (outcome.skipped.length === 0 ? '' : ` ${t('worldbook.batchSkipped').replace('{n}', String(outcome.skipped.length))}`),
        running: false,
      })
      setBatchKeys([])
      setBatchValue('')
      // The preview described the batch that just ran, so it goes with it — leaving it
      // up would describe the *next* batch as if it were this one.
      setBatchPreview(null)
      setReloadToken((token) => token + 1)
      if (Number.isInteger(outcome.revision)) props.setSelectedWorldbook({ bookId: preview.bookId, revision: outcome.revision })
    }, (error) => {
      if (request !== batchSeq.current) return
      // 没有 rejection 处理时按钮会永远停在 disabled 上。
      setBatchState({
        reason: t('common.actionFailed').replace('{reason}', String(error?.message ?? error)),
        note: '',
        running: false,
      })
    }).finally(() => {
      if (request === batchSeq.current) batchLock.current = false
    })
  }
  // The field groups, read once from the Host. Loading them here rather than
  // hard-coding them is what keeps this form and the Host's editable list from
  // drifting apart.
  const [entryFieldGroups, setEntryFieldGroups] = React.useState({ phase: 'idle', available: false, groups: [], reason: '' })
  React.useEffect(() => {
    if (typeof data.worldbookEntryFields !== 'function') {setEntryFieldGroups({phase:'done',available:false,groups:[],reason:''});return undefined}
    setEntryFieldGroups({phase:'loading',available:false,groups:[],reason:''})
    let cancelled = false
    data.worldbookEntryFields().then((outcome) => {
      if (!cancelled) {
        setEntryFieldGroups({
          phase: 'done',
          available: outcome.available,
          groups: outcome.groups,
          reason: outcome.reason,
        })
      }
    }, (error) => {
      if (!cancelled) {
        setEntryFieldGroups({ phase: 'done', available: false, groups: [], reason: String(error?.message ?? error) })
      }
    })
    return () => { cancelled = true }
  }, [data])
  const [writeState, setWriteState] = React.useState({ phase: 'idle', reason: '', note: '' })
  // The work's own global settings. The engine parsed them and took them from
  // its caller, so every activation ran on the defaults and the author had no
  // way to see or change that.
  const [settingsState, setSettingsState] = React.useState({ phase: 'idle', available: false, settings: {}, defaults: {}, specs: {}, reason: '', note: '' })
  // ---- UI-06：文本 draft 与数值 persisted 分离 -----------------------------
  //
  // 这一屏原来是**每次输入都直接提交**，而 `Number('')` 是 `0`：作者删掉输入框里的
  // 内容，落盘的立刻是 `0`。另外两个问题同源 —— 没有 requestId，所以慢响应乱序时
  // 旧响应会覆盖新反馈；没有 dirty，所以离开这一屏时编辑中的文本无声消失。
  //
  // 三个 ref/state 各管一件事：
  // - `settingDrafts` 是**文本**，只在失焦或显式保存时被解析（所以"1"→"10"→"100"
  //   是一次提交，不是三次）；
  // - `settingErrors` 是每个字段自己的校验结果，显示在**字段旁边**而不是一个稍纵即逝
  //   的 toast；
  // - `settingsWrite` 是共享的保存状态（saving / note / reason），配 `settingsSeq`
  //   这个序号：只有**最新**那次请求的结果能写进它。
  const [settingDrafts, setSettingDrafts] = React.useState({})
  const [settingErrors, setSettingErrors] = React.useState({})
  const [settingsWrite, setSettingsWrite] = React.useState({ saving: false, note: '', reason: '' })
  const settingsSeq = React.useRef(0)
  const settingsLock = React.useRef(false)
  // 数字字段里"改过但还没提交"的键。批量保存按钮据此决定是否出现，也据此知道
  // 提交哪些字段。
  const dirtySettingKeys = Object.keys(settingDrafts).filter((key) => {
    const spec = settingsState.specs[key]
    if (spec === undefined || spec.type === 'boolean') return false
    const parsed = parseWorldbookSetting(settingDrafts[key], spec)
    const persisted = settingsState.settings[key]
    return parsed.ok !== true || parsed.value !== persisted
  })
  const settingsRoot = props.root ?? ''
  React.useEffect(() => {
    settingsSeq.current += 1
    settingsLock.current = false
    setSettingsWrite({ saving: false, note: '', reason: '' })
    setSettingDrafts({})
    setSettingErrors({})
    return () => {
      settingsSeq.current += 1
      settingsLock.current = false
    }
  }, [data, settingsRoot])
  React.useEffect(() => {
    if (settingsRoot === '' || !data.available) {
      setSettingsState({ phase: 'done', available: false, settings: {}, defaults: {}, specs: {}, reason: '', note: '' })
      return undefined
    }
    let cancelled = false
    data.worldbookSettings(settingsRoot).then((outcome) => {
      if (cancelled) return
      setSettingsState({
        phase: 'done',
        available: outcome.available,
        settings: outcome.settings,
        defaults: outcome.defaults,
        specs: outcome.specs,
        reason: outcome.reason,
        note: '',
      })
    }, (error) => {
      if (!cancelled) {
        setSettingsState({ phase: 'done', available: false, settings: {}, defaults: {}, specs: {}, reason: String(error?.message ?? error), note: '' })
      }
    })
    return () => { cancelled = true }
  }, [data, settingsRoot, data.available])
  // Bumped after a write so the table re-reads the new revision. A counter
  // rather than a `useCallback` reload, matching how the rest of this file
  // drives its effects.
  const [reloadToken, setReloadToken] = React.useState(0)
  const root = props.root ?? ''
  const selectedBookId = selected === null ? '' : selected.bookId
  React.useEffect(() => {
    batchSeq.current += 1
    batchLock.current = false
    setBatchKeys([])
    setBatchPreview(null)
    setBatchState({ reason: '', note: '', running: false })
    return () => {
      batchSeq.current += 1
      batchLock.current = false
    }
  }, [data, root, selectedBookId])
  React.useEffect(() => {
    bindingSeq.current += 1
    bindingLock.current = false
    setBindingBusy(false)
    return () => {
      bindingSeq.current += 1
      bindingLock.current = false
    }
  }, [data, wbRoot])
    React.useEffect(() => {
      bookDeleteSeq.current += 1
      bookDeleteLock.current = false
      setBookDeleting(false)
      setBookToDelete(null)
      setBookDeleteError('')
      return () => {
        bookDeleteSeq.current += 1
        bookDeleteLock.current = false
      }
    }, [data, wbRoot, selectedBookId])
  React.useEffect(() => {
    entryDeleteSeq.current += 1
    entryDeleteLock.current = false
    setEntryDeleting(false)
    return () => {
      entryDeleteSeq.current += 1
      entryDeleteLock.current = false
    }
  }, [data, root, selectedBookId])
  React.useEffect(() => {
    refreshDerivedSeq.current += 1
    refreshDerivedLock.current = false
    setRefreshDerivedBusy(false)
    return () => {
      refreshDerivedSeq.current += 1
      refreshDerivedLock.current = false
    }
  }, [data, root, selectedBookId])
  React.useEffect(() => {
    entryWriteSequence.current += 1
    entryWriteLock.current = false
    setWriteState({ phase: 'idle', reason: '', note: '' })
    return () => { entryWriteSequence.current += 1; entryWriteLock.current = false }
  }, [data, root, selectedBookId])
  React.useEffect(() => {
    if (selectedBookId === '' || root === '' || !data.available) {
      setEntryTable({ phase: 'done', available: false, items: [], total: 0, revision: 0, reason: '' })
      return undefined
    }
    let cancelled = false
    setEntryTable((previous) => ({ ...previous, phase: 'loading' }))
    // The enriched list, not the raw one: §4.7 requires the source type and
    // §7.2 requires the staleness flag, and both are computed Host-side from the
    // entry's markers rather than inferred in the browser.
    data.worldbookEntrySources(root, selectedBookId).then((outcome) => {
      if (cancelled) return
      if (outcome.available && Number.isInteger(outcome.revision) && outcome.revision > 0 && outcome.revision !== selected?.revision) {
        props.setSelectedWorldbook({ bookId: selectedBookId, revision: outcome.revision })
      }
      setEntryTable({
        phase: 'done',
        available: outcome.available,
        items: outcome.entries,
        total: outcome.total,
        revision: outcome.revision,
        reason: outcome.reason,
      })
    }, (error) => {
      if (!cancelled) setEntryTable({ phase: 'done', available: false, items: [], total: 0, revision: 0, reason: String(error?.message ?? error) })
    })
    return () => { cancelled = true }
  }, [data, root, data.available, selectedBookId, reloadToken])
  React.useEffect(() => {
    setSelectedEntry(null)
    setEntryDraft(null)
    setEntryDialogOpen(false)
    setEntryReview(false)
  }, [root,selectedBookId])
  // The tester runs a real activation pass on the Host side, so the author can
  // confirm a configuration without spending a model call.
  //
  // Design §4.7 asks for two scan sources and the product offered neither. The
  // old tester ran tavern semantics against `props.messages`, and that array was
  // permanently empty — its setter was never called anywhere — so a keyword book
  // could only ever report 「本次扫描没有命中任何条目」, which is indistinguishable
  // from "my keywords are wrong". The chapter task is the design's **first**
  // choice and the default here, because it is the only source that predicts what
  // the next generation will inject.
  const [tester, setTester] = React.useState({ phase: 'idle', available: false, reason: '', result: null })
  const [scanMode, setScanMode] = React.useState('chapter')
  // The chapter the author is about to write. Seeded from the shared selection so
  // the tester and the author screen agree on which chapter is under discussion.
  const [testerChapter, setTesterChapter] = React.useState(props.selectedChapter ?? '')
  // The sample context, one message per line, `role: content` when a role is given.
  // It lives here and is pushed to the shared `scanSource` on run, so the tavern
  // path keeps one source of truth rather than two that can disagree.
  const [sampleText, setSampleText] = React.useState('')
  const [runToken, setRunToken] = React.useState(0)
  React.useEffect(() => {
    if (tab !== 'tester' || runToken === 0) return undefined
    let cancelled = false
    setTester({ phase: 'loading', available: false, reason: '', result: null })
    const done = (outcome) => {
      if (cancelled) return
      // 兼容层契约：raw-only 世界书的激活会以 `SOURCE_FORMAT_NOT_CONVERTED` 失败。
      // 那句错误码对作者毫无意义，而"这份原件还没转换、所以不能激活"是可以处置的 ——
      // 所以失败路径走 `worldbookActivationFailure`，成功路径一字未改。
      setTester({
        phase: 'done',
        available: outcome.available,
        reason: outcome.available ? outcome.reason : worldbookActivationFailure(outcome, t),
        result: outcome.result,
      })
    }
    const failed = (error) => done({
      available: false,
      reason: t('common.actionFailed').replace('{reason}', String(error?.message ?? error)),
      result: null,
    })
    if (scanMode === 'chapter') {
      // `root` is what lets the Host resolve the bound books and read the card:
      // it is the work the books belong to, and passing it is what stops one
      // work's tester from reading another work's books.
      Promise.resolve().then(() => data.previewChapterWorldbook(props.root ?? '', {
        ...(testerChapter === '' ? {} : { chapterFile: testerChapter }),
        ...(props.volume === undefined || props.volume === '' ? {} : { volume: props.volume }),
      })).then(done, failed)
    } else {
      // `book` is the library reference (`{bookId, revision}`); the Host resolves
      // it against the store.
      Promise.resolve().then(() => data.activate({
        book: props.worldbook ?? null,
        root: props.root ?? '',
        mode: 'tavern',
        messages: parseSampleMessages(sampleText),
      })).then(done, failed)
    }
    return () => { cancelled = true }
  }, [tab, runToken, scanMode, testerChapter, sampleText, data, props.worldbook, props.root, props.volume])
  // Running is an explicit action, not a side effect of opening the tab: a
  // chapter-mode pass has a real context and is worth running, but a sample-mode
  // pass against an empty box would report 「没有命中」 about a context the author
  // never wrote.
  //
  // ---- 已知 raw-only 的书：入口禁用（兼容层契约）----
  //
  // 一份只存了原件、没有转换的书，激活**一定**失败（`worldbook-activate.js:615`
  // 的 `normalizeBook` 直接抛 `SOURCE_FORMAT_NOT_CONVERTED`）。让作者按下按钮再看到
  // 一次失败，是让界面替他重跑一件已经知道结果的事 —— 所以入口在这里就禁用，
  // 并把 `conversionGap`（"缺什么"）显示出来。
  //
  // 这个判定有两个来源，按信息量排序：
  //
  // 1. **本会话导入过**的书 —— `worldbook.import` 的投影带 `conversionGap`，最完整；
  // 2. **列表投影**（`listWorldbooks`）随行带回的 `rawOnly` —— 覆盖"本会话没导入过、
  //    但库里已经躺着一本 raw-only 的书"这一情形，也就是作者下一次打开时最容易踩到的那个。
  //
  // 两处都没有记录时照旧可跑：**未知不等于不可激活**，把读不到的字段当成 `false`
  // 会让一份正常的书打不开。复用上面那个 `selectedBookId`（同一个屏幕上出现两个
  // "当前是哪本书"的变量，就是两个会各自漂移的答案）。
  const sessionGap = selectedBookId !== '' && Object.prototype.hasOwnProperty.call(rawOnlyBooks, selectedBookId)
    ? rawOnlyBooks[selectedBookId]
    : null
  const listedStates = selected === null || selected === undefined ? null : worldbookImportStates(selected)
  const rawOnlyGap = sessionGap !== null
    ? sessionGap
    : (listedStates !== null && listedStates.rawOnly === true ? listedStates.conversionGap : null)
  const activationBlocked = rawOnlyGap !== null
  const runTester = () => {
    // 入口短路，与其余四个异步按钮同形：`disabled` 只挡住按钮，挡不住
    // 快速双击在重渲染之前到达这里的那一次，也挡不住程序化触发。没有它，
    // 第二次按下会把 `runToken` 再加一次，白跑一遍激活测试。
    if (tester.phase === 'loading' || activationBlocked) return
    if (scanMode === 'sample') props.setScanSource?.(parseSampleMessages(sampleText))
    setRunToken((token) => token + 1)
  }
  const testerBody = (() => {
    const controls = h('div', null,
      h('div', { className: 'dsw-form-row' },
        h('label', { className: 'dsw-form-label', htmlFor: 'dsw-worldbook-scan-source' }, t('worldbook.scanSource')),
        h('select', {
          id: 'dsw-worldbook-scan-source',
          className: 'dsw-select',
          value: scanMode,
          onChange: (event) => { setScanMode(event.target.value); setTester({ phase: 'idle', available: false, reason: '', result: null }) },
        }, [
          h('option', { key: 'chapter', value: 'chapter' }, t('worldbook.scanChapter')),
          h('option', { key: 'sample', value: 'sample' }, t('worldbook.scanSample')),
        ])),
      scanMode === 'chapter'
        ? h('div', { className: 'dsw-form-row' },
          h('label', { className: 'dsw-form-label', htmlFor: 'dsw-worldbook-scan-chapter' }, t('worldbook.scanChapterPick')),
          h('select', {
            id: 'dsw-worldbook-scan-chapter',
            className: 'dsw-select',
            value: testerChapter,
            onChange: (event) => { setTesterChapter(event.target.value) },
          }, [h('option', { key: '', value: '' }, t('worldbook.scanChapterNone'))]
            .concat((Array.isArray(props.chapters) ? props.chapters : []).map((item) => h('option', {
              key: item.fileName,
              value: item.fileName,
            }, `${item.number === null || item.number === 0 ? '?' : item.number}. ${item.title}`)))))
        : h(FormRow, {
          t,
          label: t('worldbook.scanSampleLabel'),
          value: sampleText,
          multiline: true,
          onChange: setSampleText,
        }),
      h('div', { className: 'dsw-actions' },
        h('button', {
          type: 'button',
          className: 'dsw-button',
          onClick: runTester,
          // raw-only 的书**禁用**入口：激活一定失败，而原因（`conversionGap`）已经知道了。
          disabled: tester.phase === 'loading' || activationBlocked,
          'aria-busy': tester.phase === 'loading',
        }, t(tester.phase === 'loading' ? 'common.working' : 'worldbook.runTester'))),
      // A chapter-mode pass with no chapter named would test nothing and report
      // 「没有命中」, which reads as a verdict rather than as a missing input.
      scanMode === 'chapter' && testerChapter === ''
        ? h('p', { className: 'dsw-muted', role: 'status' }, t('worldbook.scanChapterNone'))
        : null,
      // 禁用之后必须说清为什么 —— 一个灰掉又没有理由的按钮，作者只会觉得它坏了。
      // `conversionGap` 是"缺什么"，直接来自兼容层。
      activationBlocked
        ? h('p', { className: 'dsw-note dsw-note-warn', role: 'status' },
          rawOnlyGap === '' ? t('worldbook.activateBlocked') : `${t('worldbook.activateBlocked')}（${rawOnlyGap}）`)
        : null)
    if (runToken === 0) return h('div', null, controls)
    if (tester.phase === 'loading' || tester.phase === 'idle') return h('div', null, controls, h(Skeleton, { t, lines: 6 }))
    if (!tester.available) {
      return h('div', null, controls, h(EmptyState, { t, reason: tester.reason, emptyKey: 'worldbook.entriesUnavailable', lines: 6 }))
    }
    const result = tester.result
    const rows = [
      [t('worldbook.row.mode'), String(result.mode)],
      [t('worldbook.row.unit'), String(result.unit)],
      // Which chapter was tested, when the run named one. A preview that does not
      // say what it was about is a number nobody can act on.
      [t('worldbook.row.chapter'), result.chapter === undefined || result.chapter === null
        ? '—'
        : `${result.chapter.number === null ? '?' : result.chapter.number} · ${result.chapter.title === '' ? result.chapter.path : result.chapter.title}`],
      [t('worldbook.row.activated'), String(result.activated)],
      [t('worldbook.row.excluded'), String(result.excluded)],
      // The engine names this field `loops`; reading `steps` printed 「—」 for every
// activation, which reads as "still loading" rather than "wrong field name".
      [t('worldbook.row.recursion'), recursionLine(result.recursion, t)],
      [t('worldbook.row.budget'), result.budgetDetail === undefined ? '—' : `${result.budgetDetail.used}/${result.budgetDetail.total}`],
    ]
    // Where the entries would land. §4.7 asks the tester for 注入位置 and the
    // tavern projection never carried it, so the answer was only available by
    // reading the engine's source.
    if (result.placement !== undefined && result.placement !== null) {
      rows.push([t('worldbook.row.placement'), placementLine(result.placement, t)])
    }
    // §4.7 asks the tester for 关键词: they are what the author edits when nothing
    // fires, and the engine hands them over on both sides of the verdict.
    const keywordsOf = (entry) => (Array.isArray(entry.keywords) && entry.keywords.length > 0
      ? ` [${entry.keywords.join('、')}]`
      : '')
    const hits = (result.entries ?? []).map((entry) => `${entry.comment ?? entry.key}（${entry.world}）${keywordsOf(entry)}`)
    const misses = (result.excludedEntries ?? []).map((entry) => `${entry.comment ?? entry.key}${keywordsOf(entry)}：${entry.reason}`)
    // Which books took part and which scope put each one there — the tester's
    // answer to 「这次生成会用哪几本书」.
    const books = Array.isArray(result.books) ? result.books : []
    return h('div', null,
      controls,
      h(KeyValueTable, { rows }),
      // A run that found no books is a configuration answer, not an empty scan,
      // and it is a **failure**: announced as an `alert` so a screen reader
      // interrupts with it rather than reading it in the polite queue behind
      // everything else (audit C-7 — the last of the reason-as-`status` sites).
      result.reason === undefined || result.reason === ''
        ? null
        : h('p', { className: 'dsw-note dsw-note-warn', role: 'alert' }, result.reason),
      h('p', { className: 'dsw-card-title' }, t('worldbook.booksInScan')),
      books.length === 0
        ? h('p', { className: 'dsw-muted', role: 'status' }, t('worldbook.booksInScanNone'))
        : h(SelectList, {
          t,
          items: books.map((book, index) => ({
            key: `book-${index}`,
            label: `${book.bookId}${Array.isArray(book.scopes) ? ` · ${book.scopes.join('、')}` : ''}`,
          })),
        }),
      (result.missing ?? []).length === 0
        ? null
        : h('p', { className: 'dsw-note dsw-note-warn' }, `${t('worldbook.booksMissing')}：${result.missing.join('、')}`),
      h('p', { className: 'dsw-card-title' }, t('worldbook.hits')),
      hits.length === 0
        ? h('p', { className: 'dsw-muted', role: 'status' }, t('worldbook.hitsNone'))
        : h(SelectList, { t, items: hits.map((label, index) => ({ key: `hit-${index}`, label })) }),
      h('p', { className: 'dsw-card-title' }, t('worldbook.misses')),
      misses.length === 0
        ? h('p', { className: 'dsw-muted', role: 'status' }, t('worldbook.missesNone'))
        : h(SelectList, { t, items: misses.map((label, index) => ({ key: `miss-${index}`, label })) }))
  })()
  // The entry table. Each row is one entry; selecting one opens it in the
  // editor pane. Rows are addressed by the entry's own identity, which is what
  // a write has to name to update rather than duplicate.
  const entriesBody = (() => {
    if (selectedBookId === '') return h(EmptyState, { t, emptyKey: 'worldbook.noBook' })
    if (entryTable.phase === 'loading' || entryTable.phase === 'idle') return h(Skeleton, { t, lines: 6 })
    if (!entryTable.available) {
      return h(EmptyState, { t, reason: entryTable.reason, emptyKey: 'worldbook.entriesUnavailable', lines: 6 })
    }
    if (entryTable.items.length === 0) return h(EmptyState, { t, emptyKey: 'worldbook.noEntries' })
    return h('div', null,
      // The book-level actions sit here rather than in the left column (§5.4 世界书:
      // 「左侧仅书列表及新增/导入按钮」). They act on the book whose entries are
      // listed below them, which is the pane that shows it.
      // The search box. The table was a flat list of every entry in the book, so a
      // book with a hundred entries was one undifferentiated column.
      h('div',{className:'dsw-lore-entry-filters'},h('label',null,h('span',null,t('worldbook.searchEntries')),h('input', {
        type: 'search',
        className: 'dsw-input',
        value: entryQuery,
        'aria-label': t('worldbook.searchEntries'),
        placeholder: t('worldbook.searchEntries'),
        onChange: (event) => { setEntryQuery(event.target.value) },
      })),h('label',null,h('span',null,t('v2.loreEntryFilter')),h('select',{className:'dsw-select',value:entryFilter,onChange:e=>setEntryFilter(e.target.value)},['all','enabled','disabled','constant'].map(value=>h('option',{key:value,value},t(`v2.loreFilter.${value}`))))),h('label',null,h('span',null,t('v2.loreEntrySort')),h('select',{className:'dsw-select',value:entrySort,onChange:e=>setEntrySort(e.target.value)},['source','priority','name'].map(value=>h('option',{key:value,value},t(`v2.loreSort.${value}`)))))),
      // 批量工具**仅选中条目后出现** (§5.4 世界书).
      //
      // They used to render unconditionally, above the table, with only the apply
      // button disabled — so a screen whose author had selected nothing led with a
      // field picker, a value box and three buttons that could do nothing. That is
      // the audit's §6.1 shape: a row of dead controls occupying the space the
      // current action should have.
      //
      // The trigger is a **selection**, which is also the batch's scope: a batch that
      // silently took the search filter as its scope would change rows the author never
      // looked at.
      //
      // **The way to select has to live outside the gate.** The first version of this
      // put 「选中当前 N 条」 inside the `batchKeys.length > 0` branch — and since the
      // entry table has no checkbox column, that was the *only* way to select anything.
      // The batch tools therefore became unreachable, and the test that asserted "they
      // are absent with nothing selected" passed for the wrong reason: it could not
      // tell "correctly gated" from "gated behind its own trigger".
      batchKeys.length === 0
        ? h('section', { className: 'dsw-lore-batch-panel dsw-lore-batch-empty', 'aria-labelledby': 'dsw-worldbook-batch-title' },
          h('div', { className: 'dsw-lore-batch-panel-head' },
            h('div', { className: 'dsw-lore-batch-panel-title' },
              h('span', { className: 'dsw-lore-batch-icon', 'aria-hidden': true }, '✦'),
              h('div', null,
                h('strong', { id: 'dsw-worldbook-batch-title' }, t('worldbook.batchTitle')),
                h('small', null, t('worldbook.batchNeedsSelection')))),
            h('span', { className: 'dsw-lore-batch-count', 'aria-live': 'polite' }, `0 / ${visibleEntries.length}`)),
          h('div', { className: 'dsw-lore-batch-actions' },
            h('button', {
              type: 'button',
              className: 'dsw-button dsw-button-primary',
              disabled: visibleEntries.length === 0,
              onClick: () => { setBatchKeys(visibleEntries.map((entry) => entryIdentityOf(entry))); setBatchPreview(null) },
            }, t('worldbook.batchSelectVisible').replace('{n}', String(visibleEntries.length)))))
        : h('section', { className: 'dsw-lore-batch-panel dsw-lore-batch-active', 'aria-labelledby': 'dsw-worldbook-batch-title' },
          h('div', { className: 'dsw-lore-batch-panel-head' },
            h('div', { className: 'dsw-lore-batch-panel-title' },
              h('span', { className: 'dsw-lore-batch-icon dsw-lore-batch-icon-active', 'aria-hidden': true }, '✓'),
              h('div', null,
                h('strong', { id: 'dsw-worldbook-batch-title' }, t('worldbook.batchTitle')),
                h('small', null, t('worldbook.batchSelectionCount').replace('{selected}', String(batchKeys.length)).replace('{visible}', String(visibleEntries.length))))),
            h('button', {
              type: 'button',
              className: 'dsw-button dsw-lore-batch-clear-top',
              disabled: batchPreview !== null || batchLock.current,
              onClick: () => { setBatchKeys([]); setBatchPreview(null) },
            }, t('worldbook.batchClear'))),
          h('div', { className: 'dsw-lore-batch-fields' },
        // UI-06：一行两个控件，所以**每个控件各自有一个可见标签**（而不是一行 `<span>` 加
        // 两个 `aria-label`）。审计给的两条路是「fieldset/legend 或每个控件独立 label」；
        // 这里选后者，因为这两个控件问的是两个不同的问题（改哪个字段 / 改成什么值），
        // 一个共同的 legend 反而会让读屏把两段话念成一段。
        // 窄屏下 `.dsw-form-row` 是单列（UI-02），于是它们各占一行，不会互相挤压。
        h('label', { className: 'dsw-form-label', htmlFor: 'dsw-worldbook-batch-field' }, t('worldbook.batchField')),
        h('select', {
          id: 'dsw-worldbook-batch-field',
          className: 'dsw-select',
          value: batchField,
          disabled: batchPreview !== null || batchLock.current,
          onChange: (event) => { setBatchField(event.target.value) },
        }, ['order', 'depth', 'position', 'role', 'disable', 'constant', 'group', 'sticky', 'cooldown', 'delay']
          .map((name) => h('option', { key: name, value: name }, t(`worldbook.field.${name}`)))),
        h('label', { className: 'dsw-form-label', htmlFor: 'dsw-worldbook-batch-value' }, t('worldbook.batchValue')),
        h('input', {
          id: 'dsw-worldbook-batch-value',
          type: 'text',
          className: 'dsw-input',
          value: batchValue,
          disabled: batchPreview !== null || batchLock.current,
          placeholder: t('worldbook.batchValuePlaceholder'),
          onChange: (event) => { setBatchValue(event.target.value) },
        })),
      h('div', { className: 'dsw-lore-batch-actions' },
        // Two steps, and the order is the point: 预览变更 then 确认应用. The apply
        // button is not rendered until a preview exists, so the batch cannot be run
        // without having seen it.
        batchPreview === null
          ? h('button', {
            type: 'button',
            className: 'dsw-button dsw-button-primary',
            disabled: batchKeys.length === 0 || batchState.running === true,
            onClick: () => {
              setBatchPreview({
                root,
                bookId: selectedBookId,
                revision: entryTable.revision,
                field: batchField,
                value: batchValueOf(),
                entryKeys: [...batchKeys],
                rows: batchPreviewRows(),
              })
            },
          }, t('worldbook.batchPreview').replace('{n}', String(batchKeys.length)))
          : h('button', {
            type: 'button',
            className: 'dsw-button dsw-button-primary',
            disabled: batchState.running === true,
            'aria-busy': batchState.running === true,
            onClick: runBatch,
          }, batchState.running === true
            ? t('common.working')
            : t('worldbook.batchApply').replace('{n}', String(batchKeys.length))),
        batchPreview === null
          ? null
          : h('button', {
            type: 'button',
            className: 'dsw-button',
            onClick: () => { setBatchPreview(null) },
          }, t('worldbook.batchCancel')),
        h('button', {
          type: 'button',
          className: 'dsw-button',
          disabled: visibleEntries.length === 0 || batchPreview !== null || batchLock.current,
          onClick: () => { setBatchKeys(visibleEntries.map((entry) => entryIdentityOf(entry))); setBatchPreview(null) },
        }, t('worldbook.batchSelectVisible').replace('{n}', String(visibleEntries.length))),
        h('button', {
          type: 'button',
          className: 'dsw-button',
          disabled: batchKeys.length === 0 || batchPreview !== null || batchLock.current,
          onClick: () => { setBatchKeys([]); setBatchPreview(null) },
        }, t('worldbook.batchClear'))),
      // The preview itself. One row per entry the batch would touch, with the field's
      // before and after — 「具体对象及影响」 rather than a count, which is what §5.5
      // asks a bulk change to show.
      batchPreview === null
        ? null
        : h('div', { className: 'dsw-note' },
          h('span', { className: 'dsw-pane-title' },
            fill(t('worldbook.batchPreviewTitle'), {
              n: batchPreview.rows.length,
              field: t(`worldbook.field.${batchPreview.field}`),
            })),
          batchPreview.rows.length === 0
            ? h('p', { className: 'dsw-muted', role: 'status' }, t('worldbook.batchPreviewNone'))
            : h(KeyValueTable, {
              rows: batchPreview.rows.map((row) => [row.label, `${row.before} → ${row.after}`]),
            })),
          batchState.reason === '' ? null : h('p', { className: 'dsw-note dsw-note-warn' }, batchState.reason),
          batchState.note === '' ? null : h('p', { className: 'dsw-note dsw-note-ok', role: 'status' }, batchState.note)),
      h('div',{className:'dsw-lore-entry-list'},visibleEntries.map((entry,index)=>{
        const id=entryIdentityOf(entry),mode=entry.disable?'disabled':entry.constant?'constant':entry.vectorized?'vector':'keyword'
        return h('article',{key:id,className:'dsw-lore-entry','data-disabled':entry.disable?'true':undefined,'data-selected':batchKeys.includes(id)?'true':undefined},
          h('input',{type:'checkbox',checked:batchKeys.includes(id),disabled:batchLock.current,'aria-label':t('v2.loreSelectEntry')+' · '+(entry.comment||id),onChange:e=>{setBatchKeys(keys=>e.target.checked?[...new Set([...keys,id])]:keys.filter(key=>key!==id));setBatchPreview(null)}}),
          h('button',{type:'button',className:'dsw-lore-entry-open',onClick:()=>openEntry(id),'aria-label':t('v2.worldViewEntry')+' · '+(entry.comment||id)},
            h('div',{className:'dsw-lore-entry-heading'},h('small',null,String(index+1).padStart(2,'0')),h('strong',null,entry.comment||entry.key?.join(' / ')||t('worldbook.newEntry')),h('span',{className:'dsw-v2-tag'},t(`v2.loreMode.${mode}`))),
            h('p',{className:'dsw-lore-entry-summary'},WorldbookMarkdown.summary(entry.content??'')||t('v2.planNoContent')),
            h('div',{className:'dsw-lore-entry-meta'},h('span',null,entry.key?.join(' · ')||t('v2.loreNoKeywords')),h('small',null,positionNameOf(entry.position,t)+' · '+t('worldbook.col.order')+' '+(entry.order??100)),h('small',null,sourceLabelOf(entry,t)))),
          h('button',{type:'button',className:'dsw-button dsw-lore-entry-toggle',disabled:entryWriteLock.current||batchLock.current,onClick:()=>toggleEntryEnabled(entry),'aria-label':t(entry.disable?'v2.loreEnableEntry':'v2.loreDisableEntry')+' · '+(entry.comment||id)},t(entry.disable?'v2.loreEnableEntry':'v2.loreDisableEntry')))
      })),!visibleEntries.length?h('p',{className:'dsw-muted'},t('worldbook.searchNone')):null,
      h(PageFooter, { t, loaded: entryTable.items.length, total: entryTable.total }))
  })()
  // The editor. Writes land as a new revision — the store refuses to reuse an
  // occupied revision number — so the pane reports the revision it produced
  // rather than claiming the edit replaced anything.
  let entryActions=null
  const editorPane = (() => {
    if (selectedEntry === null) {
      return h('div', null,
        h('p', { className: 'dsw-muted' }, t('worldbook.editorNote')),
        // §4.7: creating an entry from a setting establishes a reference, not a
        // copy. The action lives next to the hand-written one so the difference
        // is a choice the author makes rather than a thing they must know.
        h(FormRow, { t, label: t('worldbook.deriveFrom'), action: () => {
          if (entryWriteLock.current || typeof data.deriveWorldbookEntry !== 'function') return
          const objectPath = props.selectedSettingPath ?? ''
          if (objectPath === '') {
            setWriteState({ phase: 'idle', reason: t('worldbook.deriveNeedsSetting'), note: '' })
            return
          }
          entryWriteLock.current = true
          const request = ++entryWriteSequence.current
          setWriteState({ phase: 'writing', reason: '', note: '' })
          Promise.resolve().then(() => data.deriveWorldbookEntry(root, { bookId: selectedBookId, objectPath })).then((outcome) => {
            if (request !== entryWriteSequence.current) return
            if (!outcome.available) {
              setWriteState({ phase: 'idle', reason: outcome.reason, note: '' })
              return
            }
            setWriteState({ phase: 'idle', reason: '', note: t('worldbook.derivedEntry').replace('{n}', String(outcome.revision)) })
            setSelectedEntry(outcome.entryKey)
            setEntryEditing(true);setEntryDialogOpen(true)
            setEntryDraft(null)
            setReloadToken((token) => token + 1)
            if (Number.isInteger(outcome.revision)) props.setSelectedWorldbook({ bookId: selectedBookId, revision: outcome.revision })
            reloadLibrary()
          }, (error) => {
            if (request === entryWriteSequence.current) {
              setWriteState({ phase: 'idle', reason: String(error?.message ?? error), note: '' })
            }
          }).finally(() => {
            if (request === entryWriteSequence.current) entryWriteLock.current = false
          })
        } }))
    }
    const draft = entryDraft ?? draftOf(entryTable.items.find((entry) => entryIdentityOf(entry) === selectedEntry))
    const latestEntry=entryTable.items.find(entry=>entryIdentityOf(entry)===selectedEntry)
    const set = (field,value)=>{const previous=entryDraftRef.current??draft,next={...previous,[field]:value,_baseRevision:previous._baseRevision??entryTable.revision};entryDraftRef.current=next;cacheEntryDraft(selectedEntry,next);setEntryDraft(next)}
    // The form rendered six of the twenty-eight fields and the other twenty-two
    // were unreachable. The groups come from the Host, beside its own editable
    // list, so this screen cannot offer a field the Host would drop.
    const groups = entryFieldGroups.available ? entryFieldGroups.groups : []
    // ---- 分组的展开状态也要跨屏保持（审计 UI-07 第 3 条）------------------
    //
    // 与大纲的树同一个问题：这一屏的局部 `useState` 在切屏时销毁，而 `<details>` 的
    // 展开是 DOM 自己的状态 —— 离开一次世界书屏，作者展开的三组就全关回去了。
    //
    // 默认是「第一组开、其余关」（它下面那句注释解释了为什么），所以这里的空集合同样要
    // 当作"还没动过"而不是"全关"。
    const touchedGroups = groupsTouched===true || Array.isArray(expandedGroups)&&expandedGroups.length>0
    const groupIds = groups.map((group) => group.id)
    const groupOpen = (id) => (touchedGroups ? expandedGroups.includes(id) : id === 'basic')
    return h('div', {className:'dsw-lore-editor'},
      h('p', { className: 'dsw-muted' }, t('worldbook.fieldHint')),
      ...groups.map((group) => h('details', {
        key: group.id,
        className: 'dsw-field-group','data-group':group.id,
        // The first group is open and the rest closed: four short panes rather than
        // one twenty-eight-row table, which is the design document's 「避免挤成一张
        // 长表」. 而作者把它改过之后，改过的那个状态是权威的。
        open: groupOpen(group.id),
        onToggle: (event) => {
          const nowOpen = event === undefined || event.currentTarget === undefined
            ? !groupOpen(group.id)
            : event.currentTarget.open === true
          // 第一次改动时，基准是**当前实际显示**的那一组（只有 basic 开着），
          // 这样折叠 basic 不会顺手把其余三组也打开。
          const base = touchedGroups ? expandedGroups : ['basic'].filter((id2) => groupIds.includes(id2))
          writeGroupsTouched(true)
          writeExpandedGroups(pruneExpanded(toggleExpanded(base, group.id, nowOpen), groupIds))
        },
      },
      h('summary', null, t(`worldbook.group.${group.id}`)),
      h('div',{className:'dsw-lore-field-grid'},...group.fields.map((field) => renderLoreField(field, draft, set, t))))),
      // A group the Host does not describe cannot be rendered, and saying so beats
      // a form that silently lacks the field the author needs.
      groups.length === 0
        ? h('p', { className: 'dsw-note dsw-note-warn' }, entryFieldGroups.reason)
        : null,
      (entryActions=h('div', { className: 'dsw-actions' },
        h('button', {
          type: 'button',
          className: 'dsw-button dsw-button-primary',
          disabled: writeState.phase === 'writing'||!entryFieldGroups.available||!groups.some(group=>group.fields.length),
          onClick: () => {
            if (entryWriteLock.current || !entryFieldGroups.available || !groups.some(group=>group.fields.length) || typeof data.upsertWorldbookEntry !== 'function') return
            entryWriteLock.current = true
            const request = ++entryWriteSequence.current
            setWriteState({ phase: 'writing', reason: '', note: '' })
            // Every field the form rendered is written, driven by the Host's own
            // group list rather than by a hand-written literal. A literal here is
            // how the form came to render six fields and send six: adding a field
            // to the groups would have shown a control whose value was dropped on
            // save.
            const entry = {
              ...(selectedEntry === '' ? {} : { entryKey: selectedEntry }),
            }
            for (const group of entryFieldGroups.groups) {
              for (const field of group.fields) {
                const name = field.name
                // key and keysecondary are edited as text, so their draft slots are named
  // separately from the field they write.
  const draftKey = name === 'key' ? 'keyText' : (name === 'keysecondary' ? 'keysecondaryText' : name)
                const value = draft[draftKey]
                if (name === 'key' || name === 'keysecondary') {
                  // The engine reads a list; a blank line must not become an empty
                  // trigger word.
                  entry[name] = String(value ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '')
                  continue
                }
                // An untouched numeric field is omitted rather than sent as `NaN`:
                // an absent field keeps whatever the entry already had.
                if (value === undefined || value === '' || (typeof value === 'number' && !Number.isFinite(value))) continue
                entry[name] = value
              }
            }
            Promise.resolve().then(() => data.upsertWorldbookEntry(root, { bookId: selectedBookId, entry,expectedRevision:draft._baseRevision??entryTable.revision })).then((outcome) => {
              if (request !== entryWriteSequence.current) return
              if (!outcome.available) {
                setWriteState({ phase: 'idle', reason: outcome.reason, note: '' })
                setReloadToken(token=>token+1)
                return
              }
              setWriteState({ phase: 'idle', reason: '', note: t('worldbook.savedRevision').replace('{n}', String(outcome.revision)) })
              setSelectedEntry(outcome.entryKey)
              entryDraftCache.current.delete(`${root}:${selectedBookId}:${selectedEntry}`)
              cacheEntryDraft(outcome.entryKey,null)
              // Keep the confirmed buffer until the list refreshes, including
              // additional input typed while saving. The list may still be stale.
              const current=entryDraftRef.current??draft,next={...current,_baseRevision:outcome.revision};if(JSON.stringify(current)!==JSON.stringify(draft))cacheEntryDraft(outcome.entryKey,next);setEntryDraft(next)
              setEntryReview(false)
              setReloadToken((token) => token + 1)
              if (Number.isInteger(outcome.revision)) props.setSelectedWorldbook({ bookId: selectedBookId, revision: outcome.revision })
              reloadLibrary()
            }, (error) => {
              if (request === entryWriteSequence.current) setWriteState({ phase: 'idle', reason: String(error?.message ?? error), note: '' })
            }).finally(() => {
              if (request === entryWriteSequence.current) entryWriteLock.current = false
            })
          },
        }, t('worldbook.saveEntry')),
        // UI-05：这个按钮现在**只打开对话框**，一个 RPC 都不发（取消路径必须是零 RPC）。
        // 真正的那次提交在 `entryDeleteDialog` 里，并且带 busy 防重入。
        //
        // 提示词一样要念得出来：读屏只会念它的文本，所以名字里带"删除条目"，
        // 而对话框会展示**删的是哪一个**（触发词 + 备注）。
        selectedEntry === '' ? null : h('button', {
          type: 'button',
          className: 'dsw-button',
          onClick: () => {
            setEntryDeleteError('')
            // 把**这一刻**的条目名字抓下来：慢请求之后 `selectedEntry` 可能已经变了，
            // 而对话框上那句"你要删的是 X"说错了对象比不显示更糟。
            setEntryToDelete({
              entryKey: selectedEntry,
              revision:entryTable.revision,
              label: entryDeleteLabelOf(entryTable.items.find((entry) => entryIdentityOf(entry) === selectedEntry), t),
            })
          },
        }, t('worldbook.deleteEntry')),
        h('button',{type:'button',className:'dsw-button',disabled:writeState.phase==='writing',onClick:()=>{if(entryWriteLock.current)return;setReloadToken(token=>token+1);setEntryReview(true)}},t('v2.worldReviewLatest'))),null),
      entryReview?h('section',{className:'dsw-note'},h('h3',null,t('v2.worldReviewLatest')),h('p',null,t('v2.worldReviewHint')),h('small',null,`r${entryTable.revision}`),entryTable.phase==='loading'?h(Skeleton,{t,lines:3}):entryTable.items.some(e=>entryIdentityOf(e)===selectedEntry)?h(WorldbookMarkdown,{text:entryTable.items.find(e=>entryIdentityOf(e)===selectedEntry).content??''}):h('p',null,t('worldbook.noEntries')),
        latestEntry?h('details',{className:'dsw-details'},h('summary',null,t('v2.worldReviewFields')),h(KeyValueTable,{rows:entryFieldGroups.groups.flatMap(group=>group.fields.filter(field=>field.name!=='content').map(field=>[t(`worldbook.field.${field.name}`),Array.isArray(latestEntry[field.name])?latestEntry[field.name].join('\n'):String(latestEntry[field.name]??'')]))})):null,
        h('button',{type:'button',className:'dsw-button',disabled:writeState.phase==='writing'||entryTable.phase!=='done'||!entryTable.available||selectedEntry!==''&&!entryTable.items.some(e=>entryIdentityOf(e)===selectedEntry),onClick:()=>{if(entryWriteLock.current)return;setEntryDraft(current=>({...current??draft,_baseRevision:entryTable.revision}));setEntryReview(false);setWriteState({phase:'idle',reason:'',note:''})}},t('v2.worldUseReviewedRevision'))):null,
      writeState.reason === '' ? null : h('p', { className: 'dsw-note dsw-note-warn' }, writeState.reason),
      writeState.note === '' ? null : h('p', { className: 'dsw-note dsw-note-ok', role: 'status' }, writeState.note))
  })()
  // The global settings, rendered from the specs the Host sent — one control per
  // setting, typed by the same declaration that validates them. A second list
  // here is how a setting silently stops being editable.
  const settingsBody = (() => {
    if (settingsState.phase === 'loading' || settingsState.phase === 'idle') return h(Skeleton, { t, lines: 6 })
    if (!settingsState.available) {
      return h(EmptyState, { t, reason: settingsState.reason, emptyKey: 'worldbook.settingsUnavailable', lines: 6 })
    }
    const keys = Object.keys(settingsState.specs)
    if (keys.length === 0) return h(EmptyState, { t, emptyKey: 'worldbook.settingsUnavailable' })
    /**
     * 提交一批已解析好的字段（UI-06 第 3、4 条）。
     *
     * **一次提交一个 patch**，而不是每个字段各发一次请求：勾选框与"保存数字"按钮都
     * 走这里，于是"批量保存"是真的批量。序号 `settingsSeq` 只在**最新**那次请求落地时
     * 才写反馈 —— 慢响应乱序时旧响应不得把新反馈盖掉。
     *
     * @param {object} patch - the validated values to write.
     * @returns {void}
     */
    const submitSettings = (patch) => {
      const fields = Object.keys(patch)
      if (fields.length === 0 || settingsLock.current) return
      settingsLock.current = true
      settingsSeq.current += 1
      const requestId = settingsSeq.current
      setSettingsWrite({ saving: true, note: '', reason: '' })
      return Promise.resolve().then(() => data.setWorldbookSettings(settingsRoot, patch)).then((outcome) => {
        if (settingsSeq.current !== requestId) return
        if (outcome.available) {
          // Host 回传的 settings 是**权威的**：拿它对齐本地数值，顺手把已提交的
          // draft 清掉 —— 留着它会让 dirty 永远为真。
          const nextSettings = outcome.settings !== undefined && outcome.settings !== null
            ? { ...settingsState.settings, ...outcome.settings }
            : { ...settingsState.settings, ...patch }
          setSettingsState((previous) => ({ ...previous, settings: nextSettings, reason: '' }))
          setSettingDrafts((previous) => {
            const next = { ...previous }
            for (const key of fields) delete next[key]
            return next
          })
          setSettingErrors((previous) => {
            const next = { ...previous }
            for (const key of fields) delete next[key]
            return next
          })
          setSettingsWrite({ saving: false, note: t('worldbook.settingsSaved'), reason: '' })
          return
        }
        // 业务拒绝**保留 draft**：作者的输入还在输入框里，理由显示在字段旁边。
        setSettingsWrite({ saving: false, note: '', reason: outcome.reason })
      }, (error) => {
        // 没有 rejection 处理时 saving 会永远停在 true，按钮再也点不动。
        if (settingsSeq.current !== requestId) return
        setSettingsWrite({
          saving: false,
          note: '',
          reason: t('common.actionFailed').replace('{reason}', String(error?.message ?? error)),
        })
      }).finally(() => {
        if (settingsSeq.current === requestId) settingsLock.current = false
      })
    }
    // 校验并提交一个数字字段。**空值不提交** —— 这正是 `Number('') === 0` 那件事。
    const commitNumber = (key) => {
      const spec = settingsState.specs[key]
      const raw = Object.prototype.hasOwnProperty.call(settingDrafts, key)
        ? settingDrafts[key]
        : settingsState.settings[key]
      const parsed = parseWorldbookSetting(raw, spec)
      if (!parsed.ok) {
        setSettingErrors((previous) => ({ ...previous, [key]: t(parsed.reason) }))
        return
      }
      setSettingErrors((previous) => {
        const next = { ...previous }
        delete next[key]
        return next
      })
      submitSettings({ [key]: parsed.value })
    }
    // 「保存数字设置」：一次提交所有改过且合法的字段。不合法的那些留在原地并显示原因，
    // 而不是被静默丢掉 —— 一次"保存成功"里少写了一个字段，作者是看不出来的。
    const commitAllNumbers = () => {
      const patch = {}
      const errors = {}
      for (const key of Object.keys(settingsState.specs)) {
        if (settingsState.specs[key].type === 'boolean') continue
        if (!Object.prototype.hasOwnProperty.call(settingDrafts, key)) continue
        const parsed = parseWorldbookSetting(settingDrafts[key], settingsState.specs[key])
        if (parsed.ok) patch[key] = parsed.value
        else errors[key] = t(parsed.reason)
      }
      setSettingErrors(errors)
      submitSettings(patch)
    }
    return h('div', null,
      h('p', { className: 'dsw-muted' }, t('worldbook.settingsHint')),
      ...keys.map((key) => {
        const spec = settingsState.specs[key]
        const value = settingsState.settings[key]
        const isDefault = value === settingsState.defaults[key]
        // **draft 优先于 persisted**：编辑中的文本（包括空串）必须原样显示，
        // 否则作者删掉内容之后那个框会跳回 `0` —— 而那正是要修的那件事。
        const draft = Object.prototype.hasOwnProperty.call(settingDrafts, key)
          ? settingDrafts[key]
          : (value === undefined || value === null ? '' : String(value))
        const fieldError = settingErrors[key]
        // UI-06：这一行里的控件是**复选框或数字框**二选一，而复选框尤其需要可点的可见标签 ——
        // 它自己的点击区只有 13×13px，而"点标签"是多数人真正会做的动作。
        // id 由设置项的键拼出（`world_info_depth` 之类），键在这一屏里唯一。
        return h('div', { className: 'dsw-form-row', key },
          h('label', { className: 'dsw-form-label', htmlFor: `dsw-worldbook-setting-${key}` }, t(`worldbook.setting.${key}`)),
          spec.type === 'boolean'
            ? h('input', {
              id: `dsw-worldbook-setting-${key}`,
              type: 'checkbox',
              checked: value === true,
              disabled: settingsWrite.saving,
              // 复选框**可以即刻写**：勾选是一个完整的选择，没有"编辑中的中间态"。
              onChange: (event) => { submitSettings({ [key]: event.target.checked }) },
            })
            : Array.isArray(spec.values)
              ? h('select', {
                id: `dsw-worldbook-setting-${key}`,
                className: 'dsw-select',
                value: String(value ?? ''),
                disabled: settingsWrite.saving,
                onChange: (event) => { submitSettings({ [key]: Number(event.target.value) }) },
              }, spec.values.map((option) => {
                const optionLabels = {
                  0: 'worldbook.strategyEven',
                  1: 'worldbook.strategyCharacterFirst',
                  2: 'worldbook.strategyGlobalFirst',
                  3: 'worldbook.strategyCharacterOnly',
                }
                const labelKey = optionLabels[option]
                return h('option', {
                  key: `${key}-${option}`,
                  value: String(option),
                }, labelKey === undefined ? String(option) : t(labelKey))
              }))
              : h('input', {
              id: `dsw-worldbook-setting-${key}`,
              type: 'text',
              className: 'dsw-input',
              // `inputMode` 让窄屏给出数字键盘，而**不是** `type="number"`：
              // 后者会在作者还没打完时就把空框读成 `NaN`，正是这一步要躲开的东西。
              inputMode: 'numeric',
              value: draft,
              'aria-invalid': fieldError === undefined ? undefined : 'true',
              'aria-describedby': fieldError === undefined ? undefined : `dsw-worldbook-setting-error-${key}`,
              disabled: settingsWrite.saving,
              // **只改 draft，不提交。** 输入 "100" 不会再依次落盘 1 / 10 / 100。
              onChange: (event) => {
                const next = event.target.value
                setSettingDrafts((previous) => ({ ...previous, [key]: next }))
                setSettingErrors((previous) => {
                  if (previous[key] === undefined) return previous
                  const cleared = { ...previous }
                  delete cleared[key]
                  return cleared
                })
              },
              // 失焦提交（UI-06 第 2 条）：作者离开这个框，就是他说"这个值我填完了"的时刻。
              onBlur: () => { commitNumber(key) },
            }),
          // Naming the default next to the value is what makes "this book is
          // running on the engine's defaults" visible rather than inferred.
          h('span', { className: 'dsw-muted' }, isDefault
            ? t('worldbook.settingIsDefault')
            : t('worldbook.settingDefault').replace('{v}', String(settingsState.defaults[key]))),
          // 校验错误显示在**字段自己旁边**（相邻），而不是一个稍纵即逝的 toast。
          fieldError === undefined
            ? null
            : h('span', {
              key: 'field-error',
              id: `dsw-worldbook-setting-error-${key}`,
              className: 'dsw-stat-warn',
              role: 'alert',
            }, fieldError))
      }),
      // 数字字段的显式保存。它只在那时出现：没有改过的字段时，一个"保存"按钮会
      // 声称有事情还没做。
      dirtySettingKeys.length === 0
        ? null
        : h('div', { className: 'dsw-actions' },
          h('button', {
            type: 'button',
            className: 'dsw-button dsw-button-primary',
            disabled: settingsWrite.saving,
            'aria-busy': settingsWrite.saving ? 'true' : undefined,
            onClick: () => { commitAllNumbers() },
          }, t(settingsWrite.saving ? 'common.working' : 'worldbook.settingsSaveNumbers')),
          h('span', { className: 'dsw-stat-warn', role: 'status' },
            fill(t('worldbook.settingsDirty'), { n: String(dirtySettingKeys.length) }))),
      settingsWrite.reason === '' ? null : h('p', { className: 'dsw-note dsw-note-warn', role: 'alert' }, settingsWrite.reason),
      settingsWrite.note === '' ? null : h('p', { className: 'dsw-note dsw-note-ok', role: 'status' }, settingsWrite.note))
  })()
  // The binding layer. It answers the question the interface could not: which books a
  // generation would use, and which scope put each one there.
  const bindingBody = (() => {
    if (bindings.phase === 'loading' || bindings.phase === 'idle') return h(Skeleton, { t, lines: 6 })
    if (!bindings.available) {
      return h(EmptyState, { t, reason: bindings.reason, emptyKey: 'worldbook.bindingNone', lines: 6 })
    }
    const scopes = bindings.scopes.length === 0
      ? ['volume', 'character', 'project']
      : bindings.scopes
    return h('div', null,
      h('p', { className: 'dsw-muted' }, t('worldbook.bindingHint')),
      // What a generation would actually use, and where each book came from.
      h('span', { className: 'dsw-pane-title' }, `${t('worldbook.resolved')}（${resolution.books.length}）`),
      resolution.books.length === 0
        ? h('p', { className: 'dsw-muted', role: 'status' }, t('worldbook.resolvedNone'))
        : h(KeyValueTable, {
          rows: resolution.sources.map((source) => [
            String(source.bookId),
            `${source.decidedBy}${source.scopes.length > 1 ? ` ← ${source.scopes.join(' / ')}` : ''}`,
          ]),
        }),
      resolution.missing.length === 0
        ? null
        : h('p', { className: 'dsw-note dsw-note-warn' },
          t('worldbook.bindingMissing').replace('{k}', resolution.missing.join('、'))),
      h('span', { className: 'dsw-pane-title' }, t('worldbook.bindings')),
      h('div', { className: 'dsw-form-row' },
        // UI-06：与批量编辑行同形 —— 两个控件两个可见标签，窄屏单列各占一行。
        h('label', { className: 'dsw-form-label', htmlFor: 'dsw-worldbook-binding-scope' }, t('worldbook.bindingScope')),
        h('select', {
          id: 'dsw-worldbook-binding-scope',
          className: 'dsw-select',
          value: bindingScope,
          onChange: (event) => { setBindingScope(event.target.value) },
        }, scopes.map((scope) => h('option', { key: scope, value: scope }, scope))),
        h('label', { className: 'dsw-form-label', htmlFor: 'dsw-worldbook-binding-key' }, t('worldbook.bindingKey')),
        h('input', {
          id: 'dsw-worldbook-binding-key',
          type: 'text',
          className: 'dsw-input',
          value: bindingKey,
          placeholder: t('worldbook.bindingKey'),
          onChange: (event) => { setBindingKey(event.target.value) },
        })),
      bindings.items.length === 0
        ? h('p', { className: 'dsw-muted', role: 'status' }, t('worldbook.bindingNone'))
        : h('ul', { className: 'dsw-list' }, bindings.items.map((item, index) => h('li', {
          key: `${item.scope}-${item.key}-${item.bookId}-${index}`,
          // C-06：绑定键（`scope/key · bookId`）是一条**长且不可猜**的值，默认的单行省略号
          // 会把它截成"看得到开头、读不到结尾"，而作者要核对的正是它 —— 所以走 `-copyable`：
          // 换行读全 + 一个带名字的复制控件把它拿走。
          className: 'dsw-list-item dsw-list-item-copyable',
        },
        h('span', null, `${item.scope}${item.key === '' ? '' : `/${item.key}`} · ${item.bookId}`),
        h(CopyButton, {
          key: 'copy-binding',
          t,
          text: `${item.scope}${item.key === '' ? '' : `/${item.key}`} · ${item.bookId}`,
          label: fill(t('worldbook.copyBinding'), {
            key: `${item.scope}${item.key === '' ? '' : `/${item.key}`} · ${item.bookId}`,
          }),
        }),
        h('button', {
          key: 'unbind',
          type: 'button',
          className: 'dsw-button',
          // C-02：一次写入在飞的时候，整块面板的写入入口都关掉（忙锁是**共享**的，
          // 所以解绑在绑定的请求结束前也点不动）。
          disabled: bindingBusy,
          'aria-busy': bindingBusy ? 'true' : undefined,
          onClick: () => { writeBinding(item.bookId, false, item.scope, item.key) },
        }, t('worldbook.unbind'))))),
      // Binding the selected book at the chosen scope. The book has to be
      // selected first, because "bind this" needs a "this".
      h('div', { className: 'dsw-actions' },
        h('button', {
          type: 'button',
          className: 'dsw-button dsw-button-primary',
          // 原有的"没选书就不能绑"保留，叠加忙锁：两个条件说的是两件事。
          disabled: selected === null || bindingBusy,
          'aria-busy': bindingBusy ? 'true' : undefined,
          onClick: () => { if (selected !== null) writeBinding(selected.bookId, true) },
        }, t('worldbook.bindSelected'))),
      bindings.reason === '' ? null : h('p', { className: 'dsw-note dsw-note-warn' }, bindings.reason),
      bindings.note === '' ? null : h('p', { className: 'dsw-note dsw-note-ok', role: 'status' }, bindings.note))
  })()
  // The timed clock. `sticky` / `cooldown` / `delay` decide whether an entry
  // activates; without this panel an entry that had gone quiet looked exactly like
  // an entry whose key stopped matching.
  const clockBody = (() => {
    if (clock.phase === 'loading' || clock.phase === 'idle') return h(Skeleton, { t, lines: 6 })
    if (!clock.available || clock.state === null) {
      return h(EmptyState, { t, reason: clock.reason, emptyKey: 'worldbook.clockNone', lines: 6 })
    }
    const state = clock.state
    const pending = state.pending
    return h('div', null,
      h('p', { className: 'dsw-muted' }, t('worldbook.clockHint')),
      h(KeyValueTable, {
        rows: [
          [t('worldbook.clockUnit'), String(state.unit)],
          [t('worldbook.clockPosition'), String(state.position)],
          [t('worldbook.clockSticky'), Object.keys(state.sticky ?? {}).join('、') || t('common.none')],
          [t('worldbook.clockCooldown'), Object.keys(state.cooldown ?? {}).join('、') || t('common.none')],
          [t('worldbook.clockPending'), pending === null ? t('common.none') : `${pending.ops}${pending.recordId === null ? '' : ` · ${pending.recordId}`}`],
        ],
      }),
      // The staged diff, and the two ways to settle it. A staged diff is what an
      // unadopted candidate left behind; committing it advances the clock, and
      // discarding it leaves the clock where it was.
      h('div', { className: 'dsw-actions' },
        h('button', {
          type: 'button',
          className: 'dsw-button dsw-button-primary',
          // C-02：`pending === null` 说"没有可结算的效果"，`effectsBusy` 说"已经有一笔在飞"。
          // 提交与丢弃共用这把锁 —— 两个请求一前一后飞出去，落地的结果不可预测。
          disabled: pending === null || effectsBusy,
          'aria-busy': effectsBusy ? 'true' : undefined,
          onClick: () => { writeEffects(true) },
        }, t('worldbook.commitEffects')),
        h('button', {
          type: 'button',
          className: 'dsw-button',
          disabled: pending === null || effectsBusy,
          'aria-busy': effectsBusy ? 'true' : undefined,
          onClick: () => { writeEffects(false) },
        }, t('worldbook.discardEffects'))),
      clock.reason === '' ? null : h('p', { className: 'dsw-note dsw-note-warn' }, clock.reason),
      clock.note === '' ? null : h('p', { className: 'dsw-note dsw-note-ok', role: 'status' }, clock.note))
  })()
  const chosenEntry=entryTable.items.find(entry=>entryIdentityOf(entry)===selectedEntry)
  const entryDialog=!entryDialogOpen||selectedEntry===null||entryToDelete!==null?null:h(Dialog,{
    id:'dsw-worldbook-entry-dialog',size:'wide',t,title:chosenEntry?.comment||chosenEntry?.key?.join(' / ')||t('worldbook.newEntry'),
    onClose:()=>{if(!entryWriteLock.current)setEntryDialogOpen(false)},closeDisabled:writeState.phase==='writing',
  },h('div',{className:'dsw-book-entry-detail'},
    h('header',{className:'dsw-book-entry-cover'},h('span',{className:'dsw-v3-eyebrow'},library.items.find(book=>book.bookId===selectedBookId)?.sourceName||t('worldbook.books')),h('h2',null,chosenEntry?.comment||t('worldbook.newEntry')),
      h('div',{className:'dsw-v2-tags'},chosenEntry?h('span',{className:'dsw-v2-tag'},sourceLabelOf(chosenEntry,t)):null,h('span',{className:'dsw-v2-tag'},`${t('worldbook.col.order')} · ${chosenEntry?.order??100}`))),
    chosenEntry?h('section',{className:'dsw-book-entry-reading',hidden:entryEditing},h('dl',{className:'dsw-v3-facts'},h('div',null,h('dt',null,t('worldbook.col.key')),h('dd',null,chosenEntry.key?.join(' / ')||t('common.none'))),h('div',null,h('dt',null,t('worldbook.col.position')),h('dd',null,positionNameOf(chosenEntry.position,t)))),h(WorldbookMarkdown,{text:chosenEntry.content??''})):null,
    h('section',{className:'dsw-book-entry-edit',hidden:!entryEditing},editorPane),
    h('footer',{className:'dsw-setting-footer'},entryEditing?entryActions:h('small',{className:'dsw-muted'},t('worldbook.editorNote')),h('div',{className:'dsw-actions'},chosenEntry?h('button',{type:'button',className:'dsw-button'+(!entryEditing?' dsw-button-primary':''),disabled:writeState.phase==='writing',onClick:()=>setEntryEditing(value=>!value)},t(entryEditing?'v2.loreReadEntry':'v2.loreEditEntry')):null,h('button',{type:'button',className:'dsw-button',disabled:writeState.phase==='writing',onClick:()=>{if(!entryWriteLock.current)setEntryDialogOpen(false)}},t('common.close'))))))
  const activeBook=library.items.find(book=>book.bookId===selectedBookId)
  const createEntryDraft=()=>{if(!selectedBookId||entryWriteLock.current)return;setSelectedEntry('');const draft=entryDraftCache.current.get(root+':'+selectedBookId+':')??{keyText:'',keysecondaryText:'',content:'',comment:'',position:0,order:100,depth:4,role:0,selective:true,selectiveLogic:0,probability:100,useProbability:true,_baseRevision:entryTable.revision};setEntryDraft(draft);setEntryReview(false);setEntryEditing(true);setEntryDialogOpen(true)}
  async function toggleEntryEnabled(entry){
    if(entryWriteLock.current||batchLock.current||typeof data.upsertWorldbookEntry!=='function')return
    const ticket=++entryWriteSequence.current;entryWriteLock.current=true;setWriteState({phase:'writing',reason:'',note:''})
    try{
      const outcome=await data.upsertWorldbookEntry(root,{bookId:selectedBookId,expectedRevision:entryTable.revision,entry:{entryKey:entryIdentityOf(entry),disable:!entry.disable}})
      if(ticket!==entryWriteSequence.current)return
      if(!outcome.available)throw Error(outcome.reason)
      setWriteState({phase:'idle',reason:'',note:t('v2.loreEntryStateSaved')});props.setSelectedWorldbook({bookId:selectedBookId,revision:outcome.revision});setReloadToken(v=>v+1);reloadLibrary()
    }catch(error){if(ticket===entryWriteSequence.current)setWriteState({phase:'idle',reason:String(error.message??error),note:''})}
    finally{if(ticket===entryWriteSequence.current)entryWriteLock.current=false}
  }
  const content=tab==='tester'?testerBody:tab==='settings'?settingsBody:tab==='binding'?bindingBody:tab==='clock'?clockBody:entriesBody
  return h('section',{className:'dsw-screen dsw-book-workbench'},
    h(DataNote,{data}),
    h('header',{className:'dsw-lore-manager-head'},h('div',null,h('h2',null,t('v2.loreManagerTitle')),h('p',null,t('v2.loreManagerHint'))),h('div',{className:'dsw-lore-manager-counts'},h('strong',null,String(library.items.length)),h('span',null,t('v2.loreImportedBooks')),h('strong',null,String(projectBooks.size)),h('span',null,t('v2.loreEnabledBooks')))),
    h('div',{className:'dsw-lore-layout'},booksPane,
      h('main',{className:'dsw-lore-workspace'},
        h('header',{className:'dsw-lore-workspace-head'},h('div',null,h('small',{className:'dsw-v3-eyebrow'},t('v2.loreCurrentBook')),h('h3',null,activeBook?.sourceName||activeBook?.name||t('v2.lorePickBook')),h('p',{className:'dsw-muted'},activeBook?(entryTable.phase==='done'?entryTable.total:activeBook.entryCount??0)+' '+t('worldbook.entries')+' · '+t(projectBooks.has(selectedBookId)?'v2.loreEnabled':'v2.loreStored'):t('v2.loreNoBooks'))),
          h('div',{className:'dsw-actions'},h('button',{id:'dsw-worldbook-new-entry',type:'button',className:'dsw-button dsw-button-primary',disabled:!selectedBookId||entryWriteLock.current||activationBlocked,onClick:createEntryDraft},t('worldbook.newEntry')),h('details',{className:'dsw-lore-more'},h('summary',null,t('v2.loreBookActions')),bookTools,selectedEntry===null?h('div',{className:'dsw-lore-advanced-create'},editorPane):null))),
        h(TabStrip,{key:'tabs',items:tabs,active:tab,onSelect:setTab,panelId:'dsw-worldbook-tab',label:t('worldbook.tabs')}),
        h('section',{className:'dsw-lore-workspace-body',...tabPanelProps('dsw-worldbook-tab',tab)},content),
        writeState.reason?h('p',{className:'dsw-note dsw-note-warn',role:'alert'},writeState.reason):null,writeState.note?h('p',{className:'dsw-note dsw-note-ok',role:'status'},writeState.note):null)),
    bookNameDialog,bookExportDialog,importDialog,bookDeleteDialog,entryDeleteDialog,entryDialog)

}

/**
 * 预设屏：可检查的请求配置。
 * @param {object} props - screen props.
 * @returns {object} React element.
 */
// Mirrors compat/prompt-order.js because the browser entry is self-contained.

// Editor controls use the same field declarations as the host. Undefined values
// stay untouched until edited; nullable flags can explicitly inherit defaults.
function renderLoreField(field,draft,set,t){
  const name=field.name,key=name==='key'?'keyText':name==='keysecondary'?'keysecondaryText':name,id='dsw-lore-field-'+name,value=draft[key],label=t(`worldbook.field.${name}`)
  const common={id,className:'dsw-input',value:value==null?'':String(value),onChange:e=>set(key,e.target.value)}
  let control
  if(field.kind==='boolean'&&field.nullable){
    control=h('select',{id,className:'dsw-select',value:value==null?'inherit':String(value),onChange:e=>set(key,e.target.value==='inherit'?null:e.target.value==='true')},[['inherit','v2.loreInherit'],['true','v2.loreYes'],['false','v2.loreNo']].map(([v,k])=>h('option',{key:v,value:v},t(k))))
  }else if(field.kind==='boolean'){
    return h('label',{key:name,className:'dsw-lore-field dsw-lore-checkbox','data-field':name,htmlFor:id},h('input',{id,type:'checkbox',checked:value===true,onChange:e=>set(key,e.target.checked)}),h('span',null,label))
  }else if(field.kind==='enum'){
    control=h('select',{id,className:'dsw-select',value:value==null?'':String(value),onChange:e=>set(key,e.target.value===''?undefined:Number(e.target.value))},h('option',{value:''},t('v2.loreUnspecified')),...field.values.map(v=>h('option',{key:v,value:String(v)},t(`worldbook.value.${name}.${v}`))))
  }else if(field.kind==='number'){
    control=h('input',{...common,type:'number',min:field.min,max:field.max,step:['groupWeight','order','probability'].includes(name)?'any':1,value:value==null?'':String(field.legacyBoolean&&typeof value==='boolean'?Number(value):value),placeholder:field.nullable?t('v2.loreInherit'):'',onChange:e=>set(key,e.target.value===''?(field.nullable?null:undefined):Number(e.target.value))})
  }else if(field.kind==='characterFilter'){
    const filter=value??{},split=text=>text.split('\n').map(v=>v.trim()).filter(Boolean)
    control=h('div',{className:'dsw-lore-character-filter'},...['names','tags'].map(part=>h('label',{key:part,htmlFor:id+'-'+part},h('span',null,t(`v2.loreCharacter.${part}`)),h('textarea',{id:id+'-'+part,className:'dsw-textarea',rows:3,value:(filter[part]??[]).join('\n'),onChange:e=>set(key,{...filter,[part]:split(e.target.value)})}))),h('label',{className:'dsw-lore-checkbox'},h('input',{type:'checkbox',checked:filter.isExclude===true,onChange:e=>set(key,{...filter,isExclude:e.target.checked})}),t('v2.loreCharacter.exclude')),h('small',null,t('v2.loreCharacter.hint')))
  }else if(field.kind==='multiselect'){
    control=h('div',{className:'dsw-lore-trigger-grid'},...field.values.map(v=>h('label',{key:v,className:'dsw-lore-checkbox'},h('input',{type:'checkbox',checked:(value??[]).includes(v),onChange:e=>set(key,e.target.checked?[...new Set([...(value??[]),v])]:(value??[]).filter(item=>item!==v))}),t(`worldbook.value.triggers.${v}`))),h('small',null,t('v2.loreTriggersHint')))
  }else if(field.kind==='multiline')control=h('textarea',{...common,className:'dsw-textarea',rows:name==='content'?14:3})
  else control=h('input',{...common,type:'text'})
  return h('div',{key:name,className:'dsw-lore-field'+(['comment','content','characterFilter','triggers'].includes(name)?' dsw-lore-field-wide':''),'data-field':name},h('label',{htmlFor:['characterFilter','triggers'].includes(name)?undefined:id},label),control,name==='key'||name==='keysecondary'?h('small',null,t('v2.loreKeywordHint')):name==='vectorized'?h('small',null,t('v2.loreVectorHint')):null)
}

function WorldbookBatchImport(props){
  const {t,data,root,lock}=props,[rows,setRows]=React.useState([]),[busy,setBusy]=React.useState(false),[reason,setReason]=React.useState(''),epoch=React.useRef(0),rowsRef=React.useRef(rows)
  rowsRef.current=rows
  React.useEffect(()=>{epoch.current++;setRows([]);setReason('');setBusy(false);return()=>{epoch.current++}},[root,data])
  const update=next=>{rowsRef.current=next;setRows(next)}
  const begin=()=>{if(lock.current)return false;lock.current=true;setBusy(true);props.onBusyChange?.(true);setReason('');return true}
  const finish=ticket=>{if(ticket!==epoch.current)return;lock.current=false;setBusy(false);props.onBusyChange?.(false)}
  const pick=async files=>{
    if(!files.length||!begin())return
    const ticket=++epoch.current,items=files.map((file,index)=>({id:index,name:file.name,status:'loading',reason:'',review:null}));update(items)
    try{for(let i=0;i<files.length;i++){
      try{
        const file=files[i];if(!file.size||file.size>8*1024*1024)throw Error(t('v2.loreFileSize'))
        const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer()),review=await data.previewFileImport(root,{kind:'worldbook',name:file.name,text})
        if(ticket!==epoch.current)return
        if(!review.ok)throw Error(review.reason||t('files.failed'))
        items[i]={...items[i],status:'ready',review}
      }catch(error){if(ticket!==epoch.current)return;items[i]={...items[i],status:'error',reason:String(error?.message??error)}}
      update(items.map(item=>({...item})))
    }}finally{finish(ticket)}
  }
  const commit=async()=>{
    const items=rowsRef.current.map(item=>({...item}));if(!items.some(item=>item.status==='ready')||!begin())return
    const ticket=++epoch.current,results=[]
    try{
      for(let i=0;i<items.length;i++){
        if(items[i].status!=='ready')continue
        try{
          const fresh=await data.previewFileImport(root,{kind:'worldbook',name:items[i].name,text:items[i].review.textPreview});if(ticket!==epoch.current)return;if(!fresh.ok)throw Error(fresh.reason||t('files.failed'));items[i].review=fresh;const outcome=await data.commitFileImport(root,{reviewId:fresh.reviewId})
          if(ticket!==epoch.current)return
          if(!outcome.ok)throw Error(outcome.reason||t('files.failed'))
          results.push(outcome);items[i]={...items[i],status:'saved',outcome}
        }catch(error){if(ticket!==epoch.current)return;items[i]={...items[i],status:'error',reason:String(error?.message??error)}}
        update(items.map(item=>({...item})))
      }
      if(results.length)props.onImported?.(results,items.every(item=>item.status==='saved'))
    }catch(error){if(ticket===epoch.current)setReason(String(error?.message??error))}finally{finish(ticket)}
  }
  const retry=async row=>{
    if(!row.review||!begin())return
    const ticket=++epoch.current
    try{const fresh=await data.previewFileImport(root,{kind:'worldbook',name:row.name,text:row.review.textPreview});if(ticket!==epoch.current)return;if(!fresh.ok)throw Error(fresh.reason||t('files.failed'));const outcome=await data.commitFileImport(root,{reviewId:fresh.reviewId});if(ticket!==epoch.current)return;if(!outcome.ok)throw Error(outcome.reason||t('files.failed'));const next=rowsRef.current.map(item=>item.id===row.id?{...item,status:'saved',outcome,reason:''}:item);update(next);props.onImported?.([outcome],next.every(item=>item.status==='saved'))}
    catch(error){if(ticket===epoch.current)update(rowsRef.current.map(item=>item.id===row.id?{...item,reason:String(error?.message??error)}:item))}finally{finish(ticket)}
  }
  return h('section',{className:'dsw-lore-import'},h('label',{className:'dsw-lore-import-drop',htmlFor:'dsw-worldbook-files'},h('strong',null,t('v2.loreChooseFiles')),h('span',null,t('v2.loreFileHint')),h('input',{id:'dsw-worldbook-files',type:'file',accept:'.json,application/json',multiple:true,disabled:busy,onChange:e=>{const files=Array.from(e.target.files??[]);e.target.value='';void pick(files)}})),
    rows.length?h('ul',{className:'dsw-lore-import-files'},...rows.map(row=>h('li',{key:row.id},h('div',null,h('strong',null,row.name),h('small',null,t(`v2.loreImportStatus.${row.status}`))),row.review?.summary?h('p',null,row.review.summary.sourceFormat+' · '+(row.review.summary.entryCount??0)+' '+t('worldbook.entries')+' · '+row.review.summary.bytes+' B'):null,row.review?.summary?.rawOnly?h('p',{className:'dsw-note dsw-note-warn'},t('worldbook.importedRawOnly')+' '+(row.review.summary.conversionGap??'')):null,row.reason?h('p',{className:'dsw-note dsw-note-warn',role:'alert'},row.reason):null,row.status==='error'&&row.review?h('button',{type:'button',className:'dsw-button',disabled:busy,onClick:()=>retry(row)},t('common.retry')):null,row.status==='error'?h('button',{type:'button',className:'dsw-button',disabled:busy,onClick:()=>update(rowsRef.current.filter(item=>item.id!==row.id))},t('v2.loreRemoveFile')):null))):null,
    reason?h('p',{role:'alert',className:'dsw-note dsw-note-warn'},reason):null,
    h('div',{className:'dsw-actions'},h('button',{id:'dsw-worldbook-files-commit',type:'button',className:'dsw-button dsw-button-primary',disabled:busy||!rows.some(item=>item.status==='ready'),onClick:commit},busy?t('common.working'):t('v2.loreImportReady')+' · '+rows.filter(item=>item.status==='ready').length)),h('p',{className:'dsw-muted'},t('v2.loreImportNotEnabled')))
}
