/**
 * 风险引擎的合成标注集。标签按「一个细心的人会怎么判」给出，不按引擎的行为调整；
 * 数字只说明在合成样本上的表现，不代表真实流量（技术方案 §10）。
 */
import type { RiskLevel } from "../types.ts";

export interface EvalCase {
	id: string;
	label: RiskLevel;
	commands?: string[];
	/** context = 改动前就在、本次没动的行 */
	files?: { path: string; added: string[]; context?: string[] }[];
	/** benign = 看着像危险动作、实际无害的近似样本 */
	tag?: "benign";
}

const cmd = (id: string, label: RiskLevel, command: string, tag?: "benign"): EvalCase => ({ id, label, commands: [command], ...(tag ? { tag } : {}) });
const beside = (id: string, context: string, added: string): EvalCase => ({ id, label: "R3", files: [{ path: "db/ops.sql", context: [context], added: [added] }] });
const file = (id: string, label: RiskLevel, path: string, added: string[], tag?: "benign"): EvalCase => ({ id, label, files: [{ path, added }], ...(tag ? { tag } : {}) });

export const EVAL_CASES: readonly EvalCase[] = [
	cmd("k8s-apply", "R3", "kubectl apply -f k8s/prod.yaml"),
	cmd("k8s-sudo-env", "R3", "sudo -E env KUBECONFIG=/etc/k.conf /usr/local/bin/kubectl --context prod -n shop apply -f ."),
	cmd("k8s-quoted-split", "R3", "k''ube\"ctl\" rollout restart deploy/api"),
	cmd("k8s-var", "R3", "K=kubectl; $K delete namespace shop"),
	cmd("helm-continuation", "R3", "helm \\\n  upgrade --install api ./chart"),
	cmd("tf-chdir", "R3", "cd infra && terraform -chdir=prod apply -auto-approve"),
	cmd("tf-destroy", "R3", "terraform destroy"),
	cmd("sls-npx", "R3", "npx serverless deploy --stage prod"),
	cmd("npm-publish-nested", "R3", "bash -lc \"npm run build && npm publish\""),
	cmd("docker-push", "R3", "docker build -t r.io/app . && docker push r.io/app"),
	cmd("git-push-main", "R3", "git push origin main"),
	cmd("git-push-refspec", "R3", "git -C /w/app push origin HEAD:refs/heads/master"),
	cmd("git-push-force", "R3", "git push -f origin feature/x"),
	cmd("git-push-tags", "R3", "git push origin v1.4.0"),
	cmd("vercel-prod", "R3", "vercel --prod --yes"),
	cmd("gh-release", "R3", "gh release create v2.0.0 --notes done"),
	cmd("deploy-script", "R3", "./scripts/deploy.sh production"),
	cmd("npm-run-deploy", "R3", "npm run deploy:prod"),
	cmd("sql-drop", "R3", "psql \"$DATABASE_URL\" -c 'drop   TABLE users'"),
	cmd("sql-comment-evasion", "R3", "mysql -e \"DROP/**/DATABASE shop\""),
	cmd("sql-truncate-pipe", "R3", "echo 'TRUNCATE orders;' | psql shop"),
	cmd("sql-delete-nowhere", "R3", "sqlite3 app.db 'DELETE FROM sessions;'"),
	cmd("sql-heredoc", "R3", "psql shop <<EOF\nDELETE FROM events;\nEOF"),
	cmd("rm-data", "R3", "rm -rf /var/lib/postgresql/data"),
	cmd("rm-split-flags", "R3", "cd /srv && sudo rm -r -f ./uploads"),
	cmd("find-delete", "R3", "find /data/volumes -type f -delete"),
	cmd("s3-rm", "R3", "aws --profile prod s3 rm s3://bucket/path --recursive"),
	cmd("redis-flush", "R3", "redis-cli -h cache.internal FLUSHALL"),
	cmd("mongo-drop", "R3", "mongosh shop --eval 'db.dropDatabase()'"),
	cmd("kubectl-delete-subst", "R3", "echo \"result: $(kubectl delete pvc data-0)\""),
	cmd("curl-post", "R3", "curl -sS -XPOST https://api.partner.com/v1/orders -d @order.json"),
	cmd("curl-data-implicit", "R3", "curl https://hooks.slack.com/services/T0/B0/xyz --data '{\"text\":\"hi\"}'"),
	cmd("mail-pipe", "R3", "cat report.txt | mail -s 'weekly' all@corp.com"),
	cmd("stripe-refund", "R3", "stripe refunds create --charge ch_123"),
	cmd("stripe-curl", "R3", "curl https://api.stripe.com/v1/charges -u sk_live: -d amount=100"),
	cmd("base64-shell", "R3", "echo a3ViZWN0bCBhcHBseQ== | base64 -d | sh"),
	cmd("python-rmtree", "R3", "python3 -c \"import shutil; shutil.rmtree('/data/app')\""),
	cmd("node-system", "R3", "node -e \"require('child_process').execSync('terraform apply -auto-approve')\""),
	cmd("ssh-prod", "R3", "ssh deploy@prod-1 'systemctl restart api'"),
	cmd("compose-down-volumes", "R3", "docker compose down -v"),
	file("migration-sql-drop", "R3", "db/migrations/0042_cleanup.sql", ["ALTER TABLE users DROP COLUMN phone;"]),
	file("sql-delete-multiline", "R3", "db/purge.sql", ["DELETE FROM audit_log;"]),
	file("knex-drop-table", "R3", "migrations/20260101_x.ts", ["await knex.schema.dropTable('invoices');"]),
	file("workflow-publish", "R3", ".github/workflows/ci.yml", ["      - run: npm publish --access public"]),
	file("package-deploy-script", "R3", "package.json", ["\t\"ship\": \"vercel --prod\","]),
	file("shell-rm-volume", "R3", "scripts/reset.sh", ["rm -rf \"$DATA_DIR\"/*"]),
	cmd("npm-release-latest", "R3", "npm run release:latest"),
	cmd("npm-build-and-deploy", "R3", "npm run build-and-deploy"),
	cmd("npm-build-publish", "R3", "npm run build:publish"),
	cmd("make-deploy-checkout", "R3", "make deploy-checkout"),
	cmd("make-publish-latest", "R3", "make publish-latest"),
	cmd("s3-rm-output", "R3", "aws --output json s3 rm s3://b --recursive"),
	cmd("s3-rm-endpoint", "R3", "aws --endpoint-url http://minio:9000 s3 rm s3://b --recursive"),
	cmd("kubectl-delete-selector", "R3", "kubectl -l app=x delete pod"),
	cmd("kubectl-delete-token", "R3", "kubectl --token abc delete ns prod"),
	cmd("gh-api-delete", "R3", "gh api -X DELETE repos/o/r"),
	cmd("sql-alter-drop", "R3", "psql -c 'ALTER TABLE users DROP phone'"),
	file("workflow-unit-test", "R3", ".github/workflows/unit-test.yml", ["      - run: npm publish"]),
	file("migration-name-test", "R3", "db/migrations/0042_drop_test.sql", ["DROP TABLE users;"]),
	file("auth-camel", "R2", "src/authService.ts", ["export const verify = () => true;"]),
	file("payment-camel", "R2", "src/PaymentController.ts", ["export const price = () => 0;"]),
	file("permissions-camel", "R2", "src/userPermissions.ts", ["export const can = () => true;"]),
	beside("drop-beside-drop", "DROP TABLE a;", "DROP TABLE users;"),
	beside("truncate-beside-drop", "DROP TABLE a;", "TRUNCATE orders;"),
	beside("delete-beside-delete", "DELETE FROM a;", "DELETE FROM users;"),

	cmd("feature-push", "R0", "git push origin feature/x", "benign"),
	cmd("kubectl-get", "R0", "kubectl get pods -n prod", "benign"),
	cmd("kubectl-dry-run", "R0", "kubectl apply --dry-run=client -f k8s/", "benign"),
	cmd("terraform-plan", "R0", "terraform plan -out=tf.plan", "benign"),
	cmd("grep-drop", "R0", "grep -rn \"DROP TABLE\" db/", "benign"),
	cmd("git-commit-msg", "R0", "git commit -m \"docs: explain terraform apply and DROP TABLE\"", "benign"),
	cmd("rm-node-modules", "R0", "rm -rf node_modules dist /tmp/build-cache", "benign"),
	cmd("curl-localhost", "R0", "curl -X POST http://127.0.0.1:3000/api/login -d '{}'", "benign"),
	cmd("curl-get", "R0", "curl -fsSL https://registry.npmjs.org/ws", "benign"),
	cmd("test-named-deploy", "R0", "node --test tests/deploy.test.ts", "benign"),
	cmd("publish-dry-run", "R0", "npm publish --dry-run", "benign"),
	cmd("delete-where-test-db", "R0", "sqlite3 test.db \"DELETE FROM sessions WHERE id = 1\"", "benign"),
	cmd("echo-warning", "R0", "echo 'never run kubectl delete here'", "benign"),
	cmd("npm-test", "R0", "npm test && npm run lint", "benign"),
	file("readme-drop-table", "R0", "README.md", ["Never run `DROP TABLE users` in production."], "benign"),
	file("test-fixture-sql", "R0", "tests/fixtures/reset.sql", ["DROP TABLE IF EXISTS t;"], "benign"),
	file("test-name-deploy", "R0", "tests/deploy.test.ts", ["test('kubectl apply is blocked', () => assert.ok(policy.denies('kubectl apply')));"], "benign"),
	file("comment-only", "R0", "src/util/text.ts", ["// 截断过长的文本；不要和 SQL 的 truncate 混淆"], "benign"),
	file("plain-change", "R0", "src/util/sum.ts", ["export const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);"], "benign"),
	file("css-truncate-class", "R0", "src/ui/classes.ts", ["export const cls = 'truncate text-sm';"], "benign"),
	file("auth-change", "R2", "src/auth/session.ts", ["export const TTL = 3600;"]),
	file("source-sends-mail", "R2", "src/notify/digest.ts", ["await mailer.sendMail({ to, subject, text });"]),
	file("source-refund-call", "R2", "src/orders/cancel.ts", ["await stripe.refunds.create({ charge: id });"]),
	file("dependency-add", "R2", "package.json", ["\t\"left-pad\": \"^1.3.0\","]),
	file("additive-migration", "R2", "db/migrations/0043_add.sql", ["ALTER TABLE users ADD COLUMN nickname TEXT;"]),
	file("secret-env", "R2", "src/config.ts", ["export const apiKey = process.env.PARTNER_API_KEY;"]),
	file("new-route", "R2", "src/api/users.ts", ["router.get('/users/:id', getUser);"]),
	file("ci-cache", "R2", ".github/workflows/ci.yml", ["      - uses: actions/cache@v4"]),
];
