/** Writing and ordering hints only. Neither a daily topic nor an exchange word grants an interaction. */
const DAILY_TOPICS = [
  ["출퇴근이나 일", /출근|퇴근|지하철|버스\s*(?:타|기다|놓)|야근|회식|연차|점심시간|직장|사무실|출근길|재택근무|회의/],
  ["식사나 간식", /아침밥|아침\s*먹|점심|저녁\s*(?:먹|밥|메뉴|준비)|간식|야식|도시락|커피|아아\s*(?:한|마)|카페|라떼|맛집|집밥|밥\s*(?:먹|했|짓)|떡볶이|김치찌개|요리/],
  ["집에서 하는 일", /살림|자취|빨래|분리수거|설거지|청소|장보기|장\s*보러|집안일|수납|이사\s*(?:했|가|준비)/],
  ["취미나 휴식", /산책|걷기|러닝|조깅|운동|헬스장|필라테스|등산|독서|책\s*(?:읽|보)|드라마|영화|야구|콘서트|주말\s*(?:계획|약속)|여행|휴가|낮잠|늦잠/],
  ["날씨", /날씨|첫눈|눈이\s*(?:왔|온|내)|비가\s*(?:왔|온|내)|우산|한파|폭염|장마|미세먼지/],
] as const;

export function dailyConversationTopic(text?: string) {
  if (!text) return undefined;
  const body = text.normalize("NFKC").replace(/(?:https?:\/\/|[#@])\S+/giu, " ");
  return DAILY_TOPICS.find(([, pattern]) => pattern.test(body))?.[0];
}

/** All prompt directions are authored here. The untrusted original and the previous phrases stay in the data message. */
export function conversationGuidance(body: string, previous: readonly string[]): string {
  const topic = dailyConversationTopic(body);
  const exchange = /스하|반하[리릿링]|또하|맞팔|스팔/u.test(body);
  const openings = new Map<string, number>();
  for (const line of previous.slice(-20)) {
    const start = line.normalize("NFKC").replace(/[^가-힣a-z0-9]/giu, "").slice(0, 3);
    if (start.length === 3) openings.set(start, (openings.get(start) ?? 0) + 1);
  }
  return [
    "구체적인 질문이 있으면 그 답을 먼저 쓴다. 지난 문장은 말투 중복을 피하는 용도다. 예전에 만났다고 단정하거나 다른 대화의 사연을 가져오지 않는다.",
    topic ? `상대가 직접 꺼낸 ${topic} 이야기가 있으면 그중 한 장면에 짧게 반응한다. 교류 인사만 덧붙이지 말고 그 장면의 구체적인 말 하나를 살린다.` : "",
    exchange ? "교류 용어를 그대로 따라 쓰며 시작하지 않는다. 인사뿐이면 건넨 인사에 짧게 화답하고 없는 일상 얘기를 만들지 않는다. 답방이나 맞팔을 약속하지 않는다." : "",
    [...openings.values()].some(count => count >= 2)
      ? "최근 여러 번 쓴 첫 세 글자가 있다. 같은 시작을 조금씩 고쳐 쓰지 말고 지금 대화의 핵심으로 바로 시작한다." : "",
  ].filter(Boolean).join("\n");
}
