/** A stand-in for the accounts table, for tests and local runs: GetItem,
 * PutItem, and TransactWriteItems with the conditions PlanStore and billing use. */
type Item = Record<string, any>;

export function fakeAccountsTable() {
    const items = new Map<string, Item>();
    const client = {
        send: async (command: any) => {
            const input = command.input;
            if (input.Key) return { Item: items.get(input.Key.pk.S) };
            if (input.Item) { items.set(input.Item.pk.S, input.Item); return {}; }
            const puts = input.TransactItems.map((entry: any) => entry.Put);
            for (const put of puts) {
                const existing = items.get(put.Item.pk.S);
                if (put.ConditionExpression === 'attribute_not_exists(pk)' && existing) throw named('TransactionCanceledException');
                if (put.ConditionExpression === '#s = :created' && existing?.['status']?.S !== put.ExpressionAttributeValues[':created'].S) {
                    throw named('TransactionCanceledException');
                }
                if (put.ConditionExpression === '#v = :v' && existing?.['version']?.N !== put.ExpressionAttributeValues[':v'].N) {
                    throw named('TransactionCanceledException');
                }
            }
            for (const put of puts) items.set(put.Item.pk.S, put.Item);
            return {};
        }
    };
    return { items, client: client as any };
}

const named = (name: string) => Object.assign(new Error(name), { name });
