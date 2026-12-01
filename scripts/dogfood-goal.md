# Dogfood goal template

```text
为 goal-agent-plugin 的状态存储增加一组回归测试。
只允许修改 server/state/ 和对应测试文件。
验收：npm run verify 通过；损坏 JSON 测试证明不会静默丢状态。
不得修改产品行为、依赖或 CI。
```

Create this as a manual goal, answer clarification, inspect the proposed boundaries and acceptance criteria,
and confirm only if they match the template. The implementation must use an isolated worktree and bind
verification evidence to the committed HEAD.
