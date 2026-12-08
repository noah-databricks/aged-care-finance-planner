"""Finance planner setup: builds the finance data and driver model, the Genie space and the Lakebase planner
schema, grants the app access, then deploys the app.

Runs as a serverless job task created by the bundle (databricks bundle run setup). Safe to re-run: a re-run
rebuilds the data and returns the workbook, pack and inbox to their opening state.
"""
import argparse
import json
import sys
import time

from databricks.sdk import WorkspaceClient
from databricks.sdk.service.apps import AppDeployment, ComputeState
from databricks.sdk.service.workspace import ImportFormat

p = argparse.ArgumentParser()
p.add_argument("--root", required=True)        # bundle files path in the workspace
p.add_argument("--app", required=True)
p.add_argument("--warehouse", required=True)
p.add_argument("--project", required=True)     # Lakebase project resource name, projects/<id>
p.add_argument("--catalog", default="")
args, _ = p.parse_known_args()
ROOT = args.root if args.root.startswith("/Workspace") else "/Workspace" + args.root
sys.path.insert(0, f"{ROOT}/setup")  # __file__ isn't set in a spark_python_task
import build  # noqa: E402
import lakebase_seed  # noqa: E402
from story import story  # noqa: E402

w = WorkspaceClient()
r = build.Runner(w, args.warehouse, verbose=False)
SCHEMA = "finance_planner"
OWN_CATALOG = "finance_planner"
MODELS = ["databricks-claude-sonnet-5-5", "databricks-claude-sonnet-5", "databricks-claude-opus-5-5",
          "databricks-claude-haiku-5-5"]


def step(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def sql(q):
    return r.sql(q, q[:60], fetch=True)[0]


def q(name):
    return "`" + name.replace("`", "``") + "`"


# ------------------------------------------------------------------ 1. catalog
def choose_catalog() -> str:
    if args.catalog:
        return args.catalog
    names = {row[0] for row in sql("SHOW CATALOGS")}
    if OWN_CATALOG in names:
        return OWN_CATALOG
    default = sql("SELECT current_catalog()")[0][0]
    if default not in ("hive_metastore", "spark_catalog") and sql(f"SHOW SCHEMAS IN {q(default)} LIKE '{SCHEMA}'"):
        return default  # an earlier run used the workspace default catalog
    try:
        sql(f"CREATE CATALOG IF NOT EXISTS {q(OWN_CATALOG)} COMMENT 'Finance planner: finance data, driver model and write-back tables'")
        return OWN_CATALOG
    except Exception as e:
        step(f"Could not create catalog {OWN_CATALOG} ({str(e).splitlines()[0][:160]}); using the workspace default catalog")
    if default in ("hive_metastore", "spark_catalog"):
        raise SystemExit("The workspace default catalog is the Hive metastore. Re-run with a Unity Catalog catalog you can "
                         "create schemas in: databricks bundle run setup --params catalog=<name>")
    return default


CAT = choose_catalog()
FQ = f"{q(CAT)}.{SCHEMA}"
step(f"Catalog: {CAT}")

# ------------------------------------------------------------------ 2. finance data, driver model, Genie space
step("Building the finance data and driver model (about 3 minutes)")
build.main(["--catalog", CAT, "--schema", SCHEMA, "--warehouse_id", args.warehouse])
space_id = sql(f"SELECT value FROM {FQ}.app_config WHERE key = 'genie_space_id'")[0][0]
step(f"Genie space: {space_id}")


# ------------------------------------------------------------------ 3. model for the assistant
def pick_model() -> str:
    for name in MODELS:
        try:
            w.api_client.do("POST", f"/serving-endpoints/{name}/invocations",
                            body={"messages": [{"role": "user", "content": "Reply with OK"}], "max_tokens": 5})
            return name
        except Exception as e:
            step(f"Model {name} not available: {str(e).splitlines()[0][:160]}")
    raise SystemExit("None of the Claude models can be called from this workspace: " + ", ".join(MODELS))


MODEL = pick_model()
step(f"Assistant model: {MODEL}")

# ------------------------------------------------------------------ 4. the app's identity
app = w.apps.get(args.app)
sp = app.service_principal_client_id
step(f"App service principal: {sp}")
for g in [f"GRANT USE CATALOG ON CATALOG {q(CAT)} TO `{sp}`",
          f"GRANT USE SCHEMA, SELECT ON SCHEMA {FQ} TO `{sp}`",
          *[f"GRANT MODIFY ON TABLE {FQ}.{t} TO `{sp}`" for t in ("scenario", "scenario_driver_input", "budget_line_input")]]:
    sql(g)
w.api_client.do("PATCH", f"/api/2.0/permissions/genie/{space_id}",
                body={"access_control_list": [{"service_principal_name": sp, "permission_level": "CAN_RUN"}]})
ep_id = w.serving_endpoints.get(MODEL).id  # pay-per-token endpoints have no id and are open to every user
if ep_id:
    w.api_client.do("PATCH", f"/api/2.0/permissions/serving-endpoints/{ep_id}",
                    body={"access_control_list": [{"service_principal_name": sp, "permission_level": "CAN_QUERY"}]})

# ------------------------------------------------------------------ 5. planner schema (Lakebase)
cx, endpoint = lakebase_seed.connect(w, args.project)
with cx:
    lakebase_seed.seed(cx, w, args.warehouse, f"{CAT}.{SCHEMA}")
    story(cx, w, args.warehouse, f"{CAT}.{SCHEMA}")
    for _ in range(20):  # the app's Postgres role is created when the app's database resource is attached
        if lakebase_seed.grant(cx, sp):
            break
        time.sleep(15)
    else:
        raise SystemExit(f"The app's Postgres role {sp} does not exist. Run `databricks bundle deploy` again, then re-run setup.")
step(f"Planner schema ready on {endpoint}")

# ------------------------------------------------------------------ 6. configure and deploy the app
runtime = {"PLANNER_SCHEMA_FQN": f"{CAT}.{SCHEMA}", "DATABRICKS_GENIE_SPACE_ID": space_id,
           "DATABRICKS_SERVING_ENDPOINT_NAME": MODEL}
w.workspace.upload(f"{ROOT.removeprefix('/Workspace')}/app/runtime.json", json.dumps(runtime, indent=1).encode(),
                   format=ImportFormat.AUTO, overwrite=True)
app = w.apps.get(args.app)
if not app.compute_status or app.compute_status.state not in (ComputeState.ACTIVE, ComputeState.STARTING):
    step("Starting app compute")
    w.apps.start_and_wait(args.app)


def deployment_in_progress() -> bool:
    a = w.apps.get(args.app)
    for d in (a.pending_deployment, a.active_deployment):
        if d and d.status and d.status.state and d.status.state.value == "IN_PROGRESS":
            return True
    return False


step("Deploying the app")
deadline = time.time() + 1800
while True:
    while deployment_in_progress() and time.time() < deadline:  # starting compute deploys from the bundle path
        time.sleep(15)
    try:
        w.apps.deploy_and_wait(args.app, AppDeployment(source_code_path=f"{ROOT}/app"))
        break
    except Exception as e:
        if "in progress" not in str(e) or time.time() > deadline:
            raise
        time.sleep(30)
step(f"Done. Open the app: {w.apps.get(args.app).url}")
