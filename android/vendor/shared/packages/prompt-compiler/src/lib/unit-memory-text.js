/** One injection/length contract shared by host storage, validation and editor. */
export const UNIT_MEMORY_FORMAT=Object.freeze({volumePrefix:'【第',volumeSuffix:'卷 · 第',unitSuffix:'单元记忆】\n',separator:'\n\n'})
export const unitMemoryText=card=>`${UNIT_MEMORY_FORMAT.volumePrefix}${Number(card.volume?.split('-')[1])}${UNIT_MEMORY_FORMAT.volumeSuffix}${card.number}${UNIT_MEMORY_FORMAT.unitSuffix}${card.content??''}`
export const unitMemoryLength=card=>[...unitMemoryText(card)+UNIT_MEMORY_FORMAT.separator].length
