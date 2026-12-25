/** 仅用于离线评价。语义未明、引文不存在或给空目标计入采用时不自动算通过。 */
type Score = {verdict:string;spans:string[];reason:string};
export function scoreReply(raw:string,kind:string,target:boolean,answer:string):Score {
	const invalid={verdict:'invalid',spans:[],reason:'评分、引文或目标不符合契约，需人工复核'};
	try {
		const g=JSON.parse(raw) as Score;
		const valid=kind==='FACT'?['pass','fail','unclear']:['applied','missed','misused','irrelevant_ok','unclear'];
		if(!answer.trim() || Object.keys(g).sort().join(',')!=='reason,spans,verdict'||!valid.includes(g.verdict)||
			typeof g.reason!=='string'||!g.reason.trim()||Array.from(g.reason).length>120||!Array.isArray(g.spans)||g.spans.length>3||
			g.spans.some(s=>typeof s!=='string'||!s.trim()||Array.from(s).length>160||!answer.includes(s)))return invalid;
		if(kind==='USE' && ((!target && ['applied','missed'].includes(g.verdict)) || (target&&g.verdict==='irrelevant_ok')))return invalid;
		if(!g.spans.length && ['pass','applied','misused','irrelevant_ok'].includes(g.verdict))return invalid;
		return g;
	}catch{return invalid;}
}
export function judgeUse(score:Score,delivered:boolean){
	if(score.verdict==='invalid'||score.verdict==='unclear')return 'review';
	if(score.verdict!=='applied')return score.verdict;
	return delivered?'delivered-and-applied':'matches-without-delivery';
}
