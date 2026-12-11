export function itemText(item) {
  if (typeof item?.text === 'string') return item.text;
  if (!Array.isArray(item?.content)) return '';
  return item.content
    .filter(part => (part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text') &&
      typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

function itemTime(item, turn) {
  const value = item?.createdAt ?? item?.created_at ?? turn?.completedAt ?? turn?.completed_at;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (Number.isFinite(value) && value > 0) {
    const parsed = value >= 100_000_000_000 ? value : value * 1000;
    return new Date(parsed).toISOString();
  }
  return undefined;
}

function isFinalAgentItem(item) {
  return ['final', 'final_answer', 'finalAnswer'].includes(item?.phase);
}

function isCommentaryItem(item) {
  return String(item?.phase ?? '').toLowerCase() === 'commentary';
}

export function messagesFromTurn(turn, startOrder, sessionId) {
  if (turn?.status !== 'completed' || typeof turn.id !== 'string' || !turn.id) return [];
  const items = Array.isArray(turn.items) ? turn.items : [];
  const itemOrders = new Map();
  let nextOrder = startOrder;
  for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
    itemOrders.set(itemIndex, nextOrder);
    nextOrder += 1;
  }
  const users = items
    .map((item, itemIndex) => ({ item, itemIndex }))
    .filter(entry => entry.item?.type === 'userMessage' && typeof entry.item.id === 'string' && entry.item.id &&
      itemText(entry.item).length > 0);
  if (!users.length) return [];

  const agentItems = items
    .map((item, itemIndex) => ({ item, itemIndex }))
    .filter(entry => entry.item?.type === 'agentMessage' && typeof entry.item.id === 'string' && entry.item.id &&
      itemText(entry.item).trim());
  const finalAgents = agentItems.filter(entry => isFinalAgentItem(entry.item));
  const finalAgent = finalAgents.at(-1) ?? agentItems.filter(entry => !isCommentaryItem(entry.item)).at(-1) ?? null;
  const entries = users.map(entry => ({ ...entry, role: 'user' }));
  if (finalAgent) entries.push({ ...finalAgent, role: 'assistant' });
  entries.sort((left, right) => left.itemIndex - right.itemIndex);

  return entries.map(entry => {
    const id = entry.item.id;
    const sourceRef = {
      kind: 'codex',
      sessionId,
      turnId: turn.id,
      itemId: id,
      itemIndex: entry.itemIndex,
      role: entry.role,
      ...(entry.role === 'user' ? { userIndex: users.findIndex(user => user.itemIndex === entry.itemIndex) } : { part: 'final-answer' }),
    };
    const createdAt = itemTime(entry.item, turn);
    return {
      id,
      role: entry.role,
      text: itemText(entry.item),
      order: itemOrders.get(entry.itemIndex),
      turnId: turn.id,
      ...(createdAt ? { createdAt } : {}),
      sourceRef,
    };
  });
}
