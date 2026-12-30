/** Stable purposes shared by generation, storage, adoption and the preparation UI. */
export const PREPARATION_BLUEPRINTS = Object.freeze({
  P0: {type:'direction',slots:[
    {id:'positioning',title:'作品定位卡',hint:'题材、目标读者、预计规模、作品特色与一句话定位'},
    {id:'experience',title:'核心阅读体验卡',hint:'主要吸引力、核心情绪、持续阅读动力与主题议题'},
    {id:'style',title:'叙事风格卡',hint:'叙述视角、语言特点、描写与对话倾向、节奏与整体氛围'},
    {id:'boundaries',title:'作者要求与创作边界卡',hint:'必须保留的想法、可发挥范围、软偏好、冲突处理与待定问题'}
  ]},
  P1: {type:'story',slots:[
    {id:'premise',title:'故事核心构想卡',hint:'故事前提、开局处境、人物初步身份、目标、阻力与独特之处'},
    {id:'engine',title:'故事推进机制卡',hint:'冲突来源、持续行动的原因、行动与后果的联系、局面变化与升级'},
    {id:'mainline',title:'全书主线走向卡',hint:'开局方向、重要发展阶段、可能的转折、结局方向与待定部分'},
    {id:'growth',title:'人物成长与关系方向卡',hint:'成长议题、价值观变化、重要关系倾向与需要事件检验的选择'},
    {id:'subplots',title:'支线布局卡',hint:'支线主题、涉及人物、与主线的联系、展开及收束方向；没有明确支线时记录待定与留白'}
  ]}
})

export const blueprintForType=type=>Object.values(PREPARATION_BLUEPRINTS).find(plan=>plan.type===type)
