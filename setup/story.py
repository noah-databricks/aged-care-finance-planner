"""Opening state of the November reforecast: the Coral Pines residence manager has entered an occupancy outlook
for Jan to Jun 2027 with a note, and the overnight forecast watch has commented on it. Called by setup.py after
lakebase_seed.seed(). Writes the same inputs to the Delta write-back tables so the SQL model and Genie match."""
from lakebase_seed import delta_rows

MANAGER = "daniel.okafor@ridgeline.example"
OUTLOOK = {"2027-01-01": 93.0, "2027-02-01": 93.5, "2027-03-01": 94.0, "2027-04-01": 94.5, "2027-05-01": 95.0, "2027-06-01": 95.0}


def story(cx, w, wh: str, fq: str):
    with cx.cursor() as cur:
        for m, v in OUTLOOK.items():
            cur.execute("INSERT INTO planner.driver_input (scenario_id, residence_id, month, driver_id, value, updated_by, updated_at) "
                        "VALUES ('REFORECAST','CRP',%s,'occupancy_pct',%s,%s, now() - interval '2 days')", (m, v, MANAGER))
            cur.execute("INSERT INTO planner.input_audit (scenario_id, table_name, key_json, old_value, new_value, changed_by, changed_at) "
                        "VALUES ('REFORECAST','driver_input',%s,NULL,%s,%s, now() - interval '2 days')",
                        (f'{{"residence_id": "CRP", "month": "{m}", "driver_id": "occupancy_pct"}}', str(v), MANAGER))
        cur.execute(
            "INSERT INTO planner.cell_comment (comment_id, scenario_id, sheet, cell, row_key, author, author_role, body, created_at) VALUES "
            "('c-dan','REFORECAST','crp','CRP|occ|2027-01-01','occ','Daniel Okafor','Residence manager, Coral Pines',"
            "'Two new discharge planners start at the district hospital in January, so I expect hospital referrals to pick up. Recovering to 95% by May.', now() - interval '2 days'),"
            "('c-ai','REFORECAST','crp','CRP|occ|2027-01-01','occ','Forecast watch','AI',"
            "'This assumes occupancy recovers to 95% by May. Enquiries are down 28% over the last 3 weeks and hospital discharge referrals have fallen from 8.3 to 3.5 a week. If enquiries stay at this rate, occupancy would be 88.0% by March rather than 94.0%. Worth confirming with Daniel before this version is locked.', now() - interval '1 day')")
    cx.commit()

    rows = ", ".join(f"('REFORECAST','CRP',DATE'{m}','occupancy_pct',{v},'{MANAGER}',current_timestamp())" for m, v in OUTLOOK.items())
    for stmt in (f"DELETE FROM {fq}.scenario_driver_input WHERE scenario_id = 'REFORECAST'",
                 f"DELETE FROM {fq}.budget_line_input WHERE scenario_id = 'REFORECAST'",
                 f"DELETE FROM {fq}.scenario WHERE scenario_id = 'REFORECAST'",
                 f"INSERT INTO {fq}.scenario (scenario_id, scenario_name, base_scenario_id, description, created_by, created_at, updated_by, updated_at, locked) "
                 "VALUES ('REFORECAST', 'November reforecast', 'BASE', 'Working reforecast after the October close. Starts from Base.', "
                 "'seed', current_timestamp(), 'seed', current_timestamp(), false)",
                 f"INSERT INTO {fq}.scenario_driver_input VALUES {rows}"):
        delta_rows(w, wh, stmt)
    print("  reforecast opening state written", flush=True)
