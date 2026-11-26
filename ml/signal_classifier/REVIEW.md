# Write a blind buying-signal review

Choose a fictional sales situation you know. Write a few short turns in your
own words as a customer or salesperson. Use fresh situations and phrasing so
the review tests what happens on new conversations. A small batch can focus
on one boundary, such as asking a question versus postponing a decision.

Label each turn from the words the speaker actually says. For a customer turn
with several explicit signals, use the first applicable label in this table.

| Label | When to use it |
|---|---|
| `refusal` | The customer declines the purchase or enrollment. |
| `conditional_interest` | Buying or interest depends on a stated condition. |
| `purchase_intent` | The customer commits or requests a transaction. |
| `deferral` | The customer asks for time or explicitly postpones deciding. |
| `positive_interest` | The customer expresses approval or interest. |
| `information_request` | The customer asks for information. |
| `neutral` | The turn supports none of the above. Uncertainty alone belongs here. |

Label salesperson turns `neutral`. If a customer voices a concern, assign a
buying signal only if their words also express one. Before looking at model
output, save each labeled turn as one line of JSON in a local file. Replace
the bracketed fields in this specimen with your own text and label.

```json
{"speaker":"customer","text":"[your fictional turn]","buying_signal":"[label]"}
```

You can also give the project maintainer the same three fields in plain text.
Keep your original labels when you review the results. If you later find a
labeling mistake, save the correction separately with the reason.
