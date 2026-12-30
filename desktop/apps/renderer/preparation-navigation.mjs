const stages=['P0','P1','P2','P3','P4','P5','P6']
export const firstPreparationVolume=volumes=>[...(volumes??[])].sort((a,b)=>Number(a.id.split('-')[1])-Number(b.id.split('-')[1]))[0]?.id??'volume-01'
export const preparationStages=(volumes,volume)=>volume===firstPreparationVolume(volumes)?stages:stages.slice(2)
export function preparationPhase(volumes,volume,phase){const available=preparationStages(volumes,volume);return available.includes(phase)?phase:available[0]}
/** Global-card creation lives in the first volume; saved global cards remain book-wide. */
export const preparationTarget=(volumes,volume,phase)=>({volume:['P0','P1'].includes(phase)?firstPreparationVolume(volumes):volume,phase})
