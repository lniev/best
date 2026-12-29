-- CreateTable
CREATE TABLE "subscription_templates" (
    "kind" VARCHAR(24) NOT NULL,
    "name" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "spec" JSONB NOT NULL,

    CONSTRAINT "subscription_templates_pkey" PRIMARY KEY ("kind")
);

-- CreateTable
CREATE TABLE "subscriptions" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "request_id" UUID NOT NULL,
    "spec" JSONB NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "next_run_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_runs" (
    "id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "slot" VARCHAR(64) NOT NULL,
    "spec" JSONB NOT NULL,
    "executor" VARCHAR(12) NOT NULL,
    "device_id" UUID,
    "status" VARCHAR(16) NOT NULL DEFAULT 'queued',
    "manual" BOOLEAN NOT NULL DEFAULT false,
    "scheduled_at" TIMESTAMPTZ(3) NOT NULL,
    "lease_until" TIMESTAMPTZ(3),
    "lease_token" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "finished_at" TIMESTAMPTZ(3),
    "error" TEXT,
    "read" BOOLEAN NOT NULL DEFAULT false,
    "starred" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "subscription_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_outputs" (
    "run_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "alert" BOOLEAN NOT NULL,
    "file_id" UUID,
    "file_name" TEXT,
    "local_path" TEXT,

    CONSTRAINT "subscription_outputs_pkey" PRIMARY KEY ("run_id")
);

-- CreateTable
CREATE TABLE "action_items" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "request_id" UUID,
    "run_id" UUID,
    "title" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "due_at" TIMESTAMPTZ(3),
    "status" VARCHAR(16) NOT NULL DEFAULT 'open',
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "action_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "subscriptions_enabled_next_run_at_idx" ON "subscriptions"("enabled", "next_run_at");

-- CreateIndex
CREATE INDEX "subscriptions_user_id_deleted_at_idx" ON "subscriptions"("user_id", "deleted_at");

-- CreateIndex
CREATE UNIQUE INDEX "subscriptions_user_id_request_id_key" ON "subscriptions"("user_id", "request_id");

-- CreateIndex
CREATE INDEX "subscription_runs_executor_status_device_id_scheduled_at_idx" ON "subscription_runs"("executor", "status", "device_id", "scheduled_at");

-- CreateIndex
CREATE INDEX "subscription_runs_status_lease_until_idx" ON "subscription_runs"("status", "lease_until");

-- CreateIndex
CREATE INDEX "subscription_runs_subscription_id_scheduled_at_idx" ON "subscription_runs"("subscription_id", "scheduled_at");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_runs_subscription_id_slot_key" ON "subscription_runs"("subscription_id", "slot");

-- CreateIndex
CREATE UNIQUE INDEX "action_items_run_id_key" ON "action_items"("run_id");

-- CreateIndex
CREATE INDEX "action_items_user_id_deleted_at_status_due_at_idx" ON "action_items"("user_id", "deleted_at", "status", "due_at");

-- CreateIndex
CREATE UNIQUE INDEX "action_items_user_id_request_id_key" ON "action_items"("user_id", "request_id");

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_runs" ADD CONSTRAINT "subscription_runs_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_outputs" ADD CONSTRAINT "subscription_outputs_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "subscription_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_items" ADD CONSTRAINT "action_items_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_items" ADD CONSTRAINT "action_items_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "subscription_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "subscription_runs"
 ADD CONSTRAINT "run_status" CHECK ("status" IN ('queued','running','completed','failed','skipped')),
 ADD CONSTRAINT "run_executor" CHECK (("executor"='desktop') = ("device_id" IS NOT NULL) AND "executor" IN ('desktop','cloud')),
 ADD CONSTRAINT "run_lease" CHECK (("status"='running') = ("lease_until" IS NOT NULL AND "lease_token" IS NOT NULL));
ALTER TABLE "action_items" ADD CONSTRAINT "item_status" CHECK ("status" IN ('open','done','ignored'));

-- 只提供模板，不替用户创建或启用订阅。
INSERT INTO "subscription_templates" ("kind","name","position","spec")
SELECT kind,name,position,jsonb_build_object(
  'kind',kind,'name',name,'prompt',prompt,'cycle',cycle,'weekday',1,'time',clock,
  'timezone','Asia/Shanghai','executor','cloud','storage',storage,'action',action,'catchUp',true)
FROM (VALUES
 ('learn','每日认知拓展',1,'每天选一个我尚不熟悉的思维模型。先讲一个具体的生活或工作案例，再讲原理、适用边界与跨领域迁移，最后留一个可以口头回答的问题。避免重复最近主题。','daily','08:30','cloud','none'),
 ('review','知识点复习',2,'根据所选学习资料设计三道口述回忆题。先集中列出问题，再给出分开的参考答案与一个容易忽略的边界。','daily','09:00','none','always'),
 ('report','经营数据日报',3,'根据提供的经营数据比较最近七天订单、实收与退款。列出数据日期、关键变化和需排查的异常。没有数据时明确说明，不能估造。','weekdays','09:15','cloud','alert'),
 ('news','AI 产品观察',4,'阅读所提供的资讯材料，提取三条值得跟踪的 AI 产品变化，注明来源和日期，分别说明可借鉴的交互。','daily','08:00','cloud','none'),
 ('check','代码巡检',5,'只读检查已授权项目的最近改动或选定的代码材料，列出确有依据的问题、位置、影响与复现方法。没有发现时说明检查范围。','weekdays','10:00','none','alert'),
 ('service','服务监测',6,'根据已提供的监测记录检查服务响应时间和错误率。若最近两次 P95 都超过 500 ms 则报警，附原始数据和处理建议。','daily','10:20','none','alert')
) AS templates(kind,name,position,prompt,cycle,clock,storage,action);
