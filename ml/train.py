"""Обучение модели останова станка ЧПУ при событии ПКЭ и выгрузка результатов для сайта.

Запуск из корня репозитория:  python ml/train.py
Результат: assets/model.json (деревья случайного леса) и assets/report.json (метрики, графики, сценарии).
"""
from __future__ import annotations

import json
import os
from pathlib import Path

os.environ.setdefault("LOKY_MAX_CPU_COUNT", "4")

import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestClassifier
from sklearn.metrics import accuracy_score, confusion_matrix, f1_score, precision_score, recall_score
from sklearn.model_selection import StratifiedKFold, cross_validate, train_test_split

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "ml" / "data" / "v_ml_machine_event.csv"
ASSETS = ROOT / "assets"

SEED = 42
RF_PARAMS = dict(n_estimators=300, max_depth=8, class_weight="balanced", random_state=SEED)
PROTECTIONS = ["БАВР", "Zelio", "Нет"]
EVENTS = ["voltage_sag", "interruption", "overvoltage", "harmonic_distortion"]
EVENT_RU = {"voltage_sag": "Провал напряжения", "interruption": "Прерывание",
            "overvoltage": "Перенапряжение", "harmonic_distortion": "Превышение THD"}
PROT_RU = {"БАВР": "БАВР 072", "Zelio": "Zelio Logic", "Нет": "Без защиты"}

FEATURES = ["duration_ms", "log_duration", "depth_pct", "thd_pct", "both_inputs", "ride_through_ms", "umin_pct",
            *[f"prot_{p}" for p in PROTECTIONS], *[f"ev_{e}" for e in EVENTS]]
GROUPS = {  # объединение признаков по смыслу для важности
    "Длительность события": ["duration_ms", "log_duration"],
    "Тип защиты": [f"prot_{p}" for p in PROTECTIONS],
    "Остаточное напряжение": ["depth_pct"],
    "Допустимый перерыв питания станка": ["ride_through_ms"],
    "Тип события": [f"ev_{e}" for e in EVENTS],
    "THD": ["thd_pct"],
    "Мин. допустимое напряжение станка": ["umin_pct"],
    "Событие на обоих вводах": ["both_inputs"],
}


def load() -> pd.DataFrame:
    return pd.read_csv(DATA, encoding="utf-8-sig")


def features(d: pd.DataFrame) -> pd.DataFrame:
    X = pd.DataFrame({
        "duration_ms": d["duration_ms"], "log_duration": np.log10(d["duration_ms"]),
        "depth_pct": d["depth_pct"].fillna(100.0), "thd_pct": d["thd_pct"].fillna(0.0),
        "both_inputs": d["both_inputs"], "ride_through_ms": d["ride_through_ms"], "umin_pct": d["umin_pct"],
    })
    for p in PROTECTIONS:
        X[f"prot_{p}"] = (d["protection_type"] == p).astype(int)
    for e in EVENTS:
        X[f"ev_{e}"] = (d["event_type"] == e).astype(int)
    return X[FEATURES]


SWITCH_MS = {"БАВР": 26, "Zelio": 350, "Нет": None}  # время переключения на резервный ввод


def engineering_rule(d: pd.DataFrame, protection: pd.Series) -> pd.Series:
    """Останов по правилу: событие сильнее, чем выдерживает станок, и защита не успела переключить питание.

    Защита спасает, если переключает быстрее допустимого перерыва питания станка и событие не на обоих вводах.
    Перенапряжение останавливает станок всегда, если защита не переключила его на резервный ввод.
    Для превышения THD правило не применяется (останов в данных случаен).
    """
    sw = protection.map(lambda p: SWITCH_MS[p] if SWITCH_MS[p] is not None else np.inf)
    saved = (sw < d["ride_through_ms"]) & (d["both_inputs"] == 0)
    violation = (d["duration_ms"] > d["ride_through_ms"]) & (d["depth_pct"].fillna(100) < d["umin_pct"])
    violation = violation | (d["event_type"] == "overvoltage")
    return (violation & ~saved).astype(int)


def export_forest(rf: RandomForestClassifier) -> dict:
    trees = []
    for est in rf.estimators_:
        t = est.tree_
        v = t.value[:, 0, :]
        p1 = v[:, 1] / v.sum(axis=1)
        trees.append(dict(f=t.feature.tolist(), t=[round(float(x), 4) for x in t.threshold],
                          l=t.children_left.tolist(), r=t.children_right.tolist(), p=[round(float(x), 4) for x in p1]))
    return dict(features=FEATURES, trees=trees)


def r(x, n=3):
    return None if x is None or (isinstance(x, float) and np.isnan(x)) else round(float(x), n)


def main():
    df = load()
    X, y = features(df), df["stopped"]

    # оценка: разбиение 70/30 со стратификацией
    X_tr, X_te, y_tr, y_te = train_test_split(X, y, test_size=0.3, stratify=y, random_state=SEED)
    rf = RandomForestClassifier(**RF_PARAMS).fit(X_tr, y_tr)
    pred = rf.predict(X_te)
    no_thd = (df.loc[X_te.index, "event_type"] != "harmonic_distortion").to_numpy()
    errors = pred != y_te.to_numpy()
    metrics = dict(train=int(len(X_tr)), test=int(len(X_te)), test_stops=int(y_te.sum()),
                   accuracy=r(accuracy_score(y_te, pred)), precision=r(precision_score(y_te, pred)),
                   recall=r(recall_score(y_te, pred)), f1=r(f1_score(y_te, pred)),
                   accuracy_no_thd=r(accuracy_score(y_te[no_thd], pred[no_thd])),
                   baseline=r(1 - y_te.mean()), errors=int(errors.sum()), errors_thd=int((errors & ~no_thd).sum()),
                   confusion=confusion_matrix(y_te, pred).tolist())
    cv = cross_validate(RandomForestClassifier(**RF_PARAMS), X, y, cv=StratifiedKFold(5, shuffle=True, random_state=SEED),
                        scoring=["accuracy", "precision", "recall", "f1"])
    metrics["cv"] = {k: dict(mean=r(cv[f"test_{k}"].mean()), std=r(cv[f"test_{k}"].std()),
                             folds=[r(v) for v in cv[f"test_{k}"]]) for k in ["accuracy", "precision", "recall", "f1"]}
    imp = dict(zip(FEATURES, rf.feature_importances_))
    importance = sorted(({"name": g, "value": r(sum(imp[f] for f in fs), 4)} for g, fs in GROUPS.items()),
                        key=lambda d: -d["value"])

    # итоговая модель для сайта: обучена на всех 518 наблюдениях
    final = RandomForestClassifier(**RF_PARAMS).fit(X, y)
    ASSETS.mkdir(exist_ok=True)
    (ASSETS / "model.json").write_text(json.dumps(export_forest(final), separators=(",", ":")), encoding="utf-8")

    # инженерное правило: проверка, что оно совпадает с данными (кроме THD, где останов случаен)
    rule = engineering_rule(df, df["protection_type"])
    det = df["event_type"] != "harmonic_distortion"
    rule_fit = r((rule[det] == df.loc[det, "stopped"]).mean())
    thd_rate = r(df.loc[~det, "stopped"].mean())

    events = []
    for eid, g in df.groupby("event_id", sort=False):
        e = g.iloc[0]
        events.append(dict(id=int(eid), type=e["event_type"], dur=r(e["duration_ms"], 3), depth=r(e["depth_pct"], 4),
                           thd=r(e["thd_pct"], 2), both=int(e["both_inputs"]), m=g["machine_id"].astype(int).tolist()))

    machines = []
    for mid, g in df.groupby("machine_id"):
        st = g[g.stopped == 1]
        machines.append(dict(id=int(mid), name=g["machine_name"].iat[0], protection=g["protection_type"].iat[0],
                             ride_through_ms=r(g["ride_through_ms"].iat[0], 0), umin_pct=r(g["umin_pct"].iat[0], 0),
                             obs=int(len(g)), stops=int(len(st)), loss=r(g["actual_loss_rub"].sum(), 0),
                             loss_per_stop=r(st["actual_loss_rub"].mean(), 0)))

    rate = lambda col, order, names: [dict(key=k, name=names[k], n=int((df[col] == k).sum()),
                                           stops=int(df.loc[df[col] == k, "stopped"].sum()),
                                           share=r(df.loc[df[col] == k, "stopped"].mean())) for k in order]
    corr_cols = {"duration_ms": "Длительность события", "depth_pct": "Остаточное напряжение", "thd_pct": "THD",
                 "ride_through_ms": "Допустимый перерыв питания", "umin_pct": "Мин. допустимое напряжение", "stopped": "Останов"}
    corr = df[list(corr_cols)].corr()
    describe = []
    for col, name in [("duration_ms", "Длительность события, мс"), ("depth_pct", "Остаточное напряжение, %"),
                      ("thd_pct", "THD, %"), ("ride_through_ms", "Допустимый перерыв питания, мс"),
                      ("umin_pct", "Мин. допустимое напряжение, %"), ("actual_loss_rub", "Потери на пару, ₽")]:
        s = df[col]
        describe.append(dict(name=name, min=r(s.min(), 1), median=r(s.median(), 1), max=r(s.max(), 1),
                             mean=r(s.mean(), 1), missing=int(s.isna().sum())))

    report = dict(
        summary=dict(obs=int(len(df)), events=int(df["event_id"].nunique()), machines=int(df["machine_id"].nunique()),
                     stops=int(y.sum()), stop_share=r(y.mean()), loss=r(df["actual_loss_rub"].sum(), 0),
                     period=[df["event_start"].min()[:10], df["event_start"].max()[:10]],
                     events_total_year=150),
        by_protection=rate("protection_type", PROTECTIONS, PROT_RU),
        by_event=rate("event_type", EVENTS, EVENT_RU),
        corr=dict(names=list(corr_cols.values()), values=[[r(v, 2) for v in row] for row in corr.to_numpy()]),
        describe=describe, metrics=metrics, importance=importance, rf_params=RF_PARAMS, machines=machines,
        events=events, rule=dict(switch_ms=SWITCH_MS, fit=rule_fit, thd_rate=thd_rate),
    )
    (ASSETS / "report.json").write_text(json.dumps(report, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(json.dumps({k: metrics[k] for k in ["accuracy", "precision", "recall", "f1", "accuracy_no_thd", "errors", "errors_thd"]}),
          "CV acc", metrics["cv"]["accuracy"]["mean"], "±", metrics["cv"]["accuracy"]["std"])
    print("правило совпадает с данными (без THD):", rule_fit, "| доля остановов при THD:", thd_rate)


if __name__ == "__main__":
    main()
