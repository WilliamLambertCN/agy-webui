const SUBAGENT_REQUEST = '请尝试调用原生子代理工具（invoke_subagent），将下方任务交给后台子代理。如果未填写任务或无法派发，请告诉我。\n\n任务：\n';

export function addSubagentRequest(draft: string): string {
  return draft.startsWith(SUBAGENT_REQUEST) ? draft : `${SUBAGENT_REQUEST}${draft}`;
}
