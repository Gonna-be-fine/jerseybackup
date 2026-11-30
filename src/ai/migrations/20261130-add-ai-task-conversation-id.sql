-- Run once on production MySQL before deploying the concept workflow.
ALTER TABLE ai_tasks
  ADD COLUMN conversationId VARCHAR(100) NULL;
