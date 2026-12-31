"""Offline checks. Run with Python 3, PyYAML, and HELM=helm or HELM=helm3."""

import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

import yaml


CHART = Path(__file__).resolve().parents[1] / "helm" / "kube-startup-cpu-dashboard"
NAMESPACE = "measurement"
RELEASE = "history"
POSTGRES = ("--set", "database.mode=postgres,database.postgres.existingSecret=external-db")


def render(*args, profile=None, reject=False, chart=CHART):
    command = [os.environ.get("HELM", "helm"), "template", RELEASE, str(chart),
               "--namespace", NAMESPACE, "--dry-run=client"]
    if profile:
        command.extend(["-f", str(CHART / "profiles" / (profile + ".yaml"))])
    result = subprocess.run([*command, *args], capture_output=True, text=True)
    if reject:
        if result.returncode == 0:
            raise AssertionError(f"Unexpectedly accepted {args}")
        return result.stderr
    if result.returncode:
        raise AssertionError(result.stderr)
    return [obj for obj in yaml.safe_load_all(result.stdout) if obj]


def resources(objects, kind):
    return {obj["metadata"]["name"]: obj for obj in objects if obj["kind"] == kind}


def workloads(objects):
    return {obj["metadata"]["labels"]["app.kubernetes.io/component"]: obj["spec"]
            for obj in objects if obj["kind"] == "Deployment"}


def pod(workload):
    return workload["template"]["spec"]


def environment(workload):
    return {entry["name"]: entry.get("value", entry.get("valueFrom"))
            for entry in pod(workload)["containers"][0]["env"]}


class ChartTests(unittest.TestCase):
    def test_demo_and_source_health_are_explicit(self):
        for flag in ("true","false"):
            docs = render("--set", f"experience.demo={flag},experience.sourceHealth={flag}")
            env = {item["name"]: item.get("value") for item in pod(workloads(docs)["dashboard"])["containers"][0]["env"]}
            self.assertEqual(env["DEMO_MODE"], flag)
            self.assertEqual("INGESTER_HEALTH_SERVICE" in env, flag == "true")
            self.assertEqual("history-ingester-health" in resources(docs, "Service"), flag == "true")

    def test_ingress_uses_only_oidc_with_tls(self):
        docs = render("--set", "ingress.enabled=true,ingress.className=nginx,ingress.controllerNamespace=edge,ingress.host=cpu.example.org,ingress.tlsSecret=cert,auth.existingSecret=oidc")
        spec = resources(docs, "Ingress")["history-dashboard"]["spec"]
        self.assertEqual(spec["tls"][0]["secretName"], "cert")
        path = spec["rules"][0]["http"]["paths"][0]
        self.assertEqual(path["backend"]["service"]["name"], "boost-dashboard-route")
        self.assertEqual(path["path"], "/boost-dashboard")
        self.assertEqual(pod(workloads(docs)["dashboard"])["containers"][1]["envFrom"][0]["secretRef"]["name"], "oidc")
        render("--set", "ingress.enabled=true", reject=True)
        render("--set", "experience.revertWindowSeconds=0", reject=True)
        render("--set", "security.readOnlyRootFilesystem=false", reject=True)

    def test_portable_profiles(self):
        for profile in ("kubernetes", "rancher", "kind", "openshift"):
            with self.subTest(profile=profile):
                objects = render(profile=profile)
                apps = workloads(objects)
                self.assertEqual(set(apps), {"dashboard", "ingester"})
                self.assertEqual(len(resources(objects, "Deployment")), 2)
                self.assertFalse(resources(objects, "StatefulSet"))
                self.assertFalse(resources(objects, "Route"))
                self.assertFalse(resources(objects, "VirtualService"))
                images = set()
                for component, app in apps.items():
                    spec = pod(app)
                    container, = spec["containers"]
                    images.add(container["image"])
                    self.assertEqual(container["args"], [component])
                    self.assertNotIn("command", container)
                    self.assertTrue(spec["securityContext"]["runAsNonRoot"])
                    self.assertTrue(container["securityContext"]["readOnlyRootFilesystem"])
                    self.assertFalse(container["securityContext"]["allowPrivilegeEscalation"])
                    self.assertLessEqual(app["selector"]["matchLabels"].items(),
                                         app["template"]["metadata"]["labels"].items())
                    if profile == "openshift":
                        for fixed_id in ("runAsUser", "runAsGroup", "fsGroup"):
                            self.assertNotIn(fixed_id, spec["securityContext"])
                            self.assertNotIn(fixed_id, container["securityContext"])
                    else:
                        self.assertEqual(spec["securityContext"]["runAsUser"], 65532)
                        self.assertEqual(spec["securityContext"]["runAsGroup"], 65532)
                    if profile == "kind":
                        self.assertEqual(container["imagePullPolicy"], "Never")
                self.assertEqual(len(images), 1)
                self.assertFalse(pod(apps["dashboard"])["automountServiceAccountToken"])
                self.assertEqual(environment(apps["ingester"])["DASHBOARD_URL"],
                                 "http://boost-dashboard:80/api/boost-events")
                for name in ("boost-dashboard", "startup-boost-dashboard"):
                    service = resources(objects, "Service")[name]["spec"]
                    self.assertEqual(service["type"], "ClusterIP")
                    self.assertEqual(service["ports"][0]["port"], 80)
                    self.assertEqual(service["selector"], apps["dashboard"]["selector"]["matchLabels"])

    def test_release_image_and_artifact_hub_metadata(self):
        metadata = yaml.safe_load((CHART / "Chart.yaml").read_text())
        values = yaml.safe_load((CHART / "values.yaml").read_text())
        version = metadata["version"]
        self.assertEqual(metadata["appVersion"], version)
        self.assertEqual(values["image"]["tag"], version)
        root = CHART.parents[2]
        self.assertIn(f'org.opencontainers.image.version="{version}"', (root / "Dockerfile").read_text())
        for filename in ("package.json", "package-lock.json"):
            package = json.loads((root / "cmd/dashboard" / filename).read_text())
            self.assertEqual(package["version"], version)
            if "packages" in package:
                self.assertEqual(package["packages"][""]["version"], version)
        ref = values["image"]["repository"] + ":" + version
        self.assertEqual(yaml.safe_load(metadata["annotations"]["artifacthub.io/images"])[0]["image"], ref)
        for app in workloads(render()).values():
            self.assertEqual(pod(app)["containers"][0]["image"], ref)
        devfile = (root / "Dockerfile.dev").read_text()
        self.assertIn(f'org.opencontainers.image.version="{version}"', devfile)
        self.assertIn(f"ARG PRODUCTION_IMAGE={ref}\n", devfile)
        for guide in (CHART / "README.md", root / "README.md"):
            text = guide.read_text()
            commands = re.findall(r"^helm (?:install|upgrade|template) .*oci://.*$", text, re.M)
            self.assertTrue(commands, guide)
            for command in commands:
                self.assertEqual(re.findall(r"--version[ =]([^ ]+)", command), [version], command)
            self.assertIn(f"docker pull {ref}\n", text)
            self.assertIn(f"docker pull {ref}-dev\n", text)

    def test_minimum_runtime_permissions(self):
        docs = render("--set", "controller.namespace=booster")
        accounts = resources(docs, "ServiceAccount")
        self.assertEqual(set(accounts), {"history-ingester", "history-dashboard"})
        for component, app in workloads(docs).items():
            sa = pod(app)["serviceAccountName"]
            self.assertEqual(sa, "history-" + component)
            self.assertFalse(accounts[sa]["automountServiceAccountToken"])
            self.assertEqual(pod(app)["automountServiceAccountToken"], component == "ingester")
        for obj in docs:
            if obj["kind"].endswith("Binding"):
                self.assertEqual(obj["subjects"], [{"kind": "ServiceAccount", "name": "history-ingester",
                                                  "namespace": NAMESPACE}])
        def permissions(role):
            return {(tuple(r["apiGroups"]), tuple(r["resources"]), tuple(r["verbs"]),
                     tuple(r.get("resourceNames", []))) for r in role["rules"]}
        roles = {r["metadata"]["namespace"]: r for r in resources(docs, "Role").values()}
        self.assertEqual(permissions(roles[NAMESPACE]), {
            (("coordination.k8s.io",), ("leases",), ("get", "update"), ("log-ingester",)),
            (("coordination.k8s.io",), ("leases",), ("create",), ())})
        self.assertEqual(permissions(roles["booster"]), {
            (("",), ("pods",), ("list",), ()), (("",), ("pods/log",), ("get",), ())})
        reader, = resources(docs, "ClusterRole").values()
        self.assertEqual(permissions(reader), {
            (("",), ("pods",), ("get", "list"), ()), (("apps",), ("replicasets",), ("get",), ()),
            (("batch",), ("jobs",), ("get",), ())})

    def test_workload_namespace_scope_is_explicit(self):
        args = ("--set", "controller.namespace=booster,rbac.scope=namespaces,rbac.workloadNamespaces={blue,green}")
        docs = render(*args)
        for kind in ("ClusterRole", "ClusterRoleBinding"):
            self.assertFalse(resources(docs, kind))
        for kind in ("Role", "RoleBinding"):
            self.assertEqual(sorted(o["metadata"]["namespace"] for o in docs if o["kind"] == kind),
                             sorted(["blue", "green", "booster", NAMESPACE]))
        for role in (o for o in docs if o["kind"] == "Role" and o["metadata"]["namespace"] in ["blue", "green"]):
            self.assertEqual([r["resources"] for r in role["rules"]], [["pods"], ["replicasets"], ["jobs"]])
        for s in ("rbac.scope=namespaces", "rbac.workloadNamespaces={blue,green}",
                  "rbac.scope=namespaces,rbac.workloadNamespaces={blue,blue}"):
            self.assertTrue(render("--set", s, reject=True))

    def test_admin_managed_rbac_keeps_stable_accounts(self):
        docs = render("--set", "rbac.create=false")
        self.assertEqual(len(resources(docs, "ServiceAccount")), 2)
        self.assertFalse([d for d in docs if d["apiVersion"].startswith("rbac.")])

    def test_scc_is_optional_and_never_elevated(self):
        for profile in ("openshift", "openshift-route"):
            self.assertNotIn("history-scc", resources(render(profile=profile), "Role"))
            for scc in ("restricted-v2", "restricted-v3"):
                docs = render("--set", "rbac.openShiftSCC=" + scc, profile=profile)
                self.assertFalse(resources(docs, "SecurityContextConstraints"))
                self.assertEqual(resources(docs, "Role")["history-scc"]["rules"], [
                    {"apiGroups": ["security.openshift.io"], "resources": ["securitycontextconstraints"],
                     "resourceNames": [scc], "verbs": ["use"]}])
                binding = resources(docs, "RoleBinding")["history-scc"]
                self.assertEqual({(s["namespace"], s["name"]) for s in binding["subjects"]},
                                 {(NAMESPACE, "history-dashboard"), (NAMESPACE, "history-ingester")})
                for app in workloads(docs).values():
                    spec = pod(app)
                    self.assertEqual(spec.get("hostUsers"), False if scc == "restricted-v3" else None)
                    self.assertNotIn("runAsUser", spec["securityContext"])
        self.assertTrue(render("--set", "rbac.openShiftSCC=restricted-v2", reject=True))
        for scc in ["anyuid", "privileged", "hostnetwork"]:
            self.assertTrue(render("--set", "rbac.openShiftSCC=" + scc, profile="openshift", reject=True))

    def test_network_policy_component_selectors(self):
        self.assertFalse(resources(render(), "NetworkPolicy"))
        for profile in ("rancher", "kubernetes", "openshift", "openshift-route", "istio"):
            docs = render("--set", "networkPolicy.enabled=true", profile=profile)
            apps = workloads(docs)
            policies = resources(docs, "NetworkPolicy")
            self.assertEqual(len(policies), 2)
            self.assertEqual(policies["history-ingester"]["spec"]["ingress"], [{"from": [{"podSelector": apps["dashboard"]["selector"]}], "ports": [{"port": 8080, "protocol": "TCP"}]}])
            db = next(o["spec"] for n, o in policies.items() if n != "history-ingester")
            self.assertEqual(db["podSelector"], apps["dashboard"]["selector"])
            self.assertEqual(db["ingress"][0]["from"], [{"podSelector": apps["ingester"]["selector"]}])
            self.assertEqual(db["ingress"][0]["ports"][0]["port"], 8080)
            if profile in ("istio", "openshift-route"):
                self.assertEqual(db["ingress"][1]["ports"][0]["port"], 4180 if profile == "openshift-route" else 8080)
            else:
                self.assertEqual(len(db["ingress"]), 1)

    def test_restricted_egress(self):
        rule = {"to": [{"ipBlock": {"cidr": "192.0.2.10/32"}}],
                "ports": [{"protocol": "TCP", "port": 6443}]}
        flags = ("--set", "networkPolicy.enabled=true,networkPolicy.restrictEgress=true")
        opts = ("--set-json", "networkPolicy.ingesterEgress=" + json.dumps([rule]))
        self.assertTrue(render(*flags, reject=True))
        self.assertTrue(render(*opts, reject=True))
        self.assertTrue(render(*flags, *opts, *POSTGRES, reject=True))
        self.assertTrue(render(*flags, "--set-json", "networkPolicy.ingesterEgress=[{}]", reject=True))
        docs = render(*flags, *opts)
        policies = resources(docs, "NetworkPolicy")
        self.assertEqual(policies["history-dashboard"]["spec"]["egress"], [])
        eg = policies["history-ingester"]["spec"]["egress"]
        self.assertEqual(eg[0]["to"], [{"podSelector": workloads(docs)["dashboard"]["selector"]}])
        self.assertEqual(eg[1:], [rule])

    def test_single_sqlite_writer_retains_storage(self):
        objects = render()
        app = workloads(objects)["dashboard"]
        self.assertEqual(app["replicas"], 1)
        self.assertEqual(app["strategy"], {"type": "Recreate"})
        claim, = resources(objects, "PersistentVolumeClaim").values()
        self.assertEqual(claim["metadata"]["annotations"]["helm.sh/resource-policy"], "keep")
        self.assertEqual(claim["metadata"]["annotations"]["kube-startup-cpu-dashboard/sqlite-id"], "65532")
        self.assertEqual(pod(app)["securityContext"]["fsGroup"], 65532)
        self.assertEqual(claim["spec"]["accessModes"], ["ReadWriteOnce"])
        self.assertEqual(environment(app)["RETENTION_DAYS"], "30")
        self.assertEqual(pod(app)["volumes"][0]["persistentVolumeClaim"]["claimName"],
                         claim["metadata"]["name"])
        self.assertNotIn("DATABASE_URL", environment(app))

    def test_legacy_claim_is_referenced_only_and_verified_read_only(self):
        name = "data-startup-boost-dashboard-0"
        objects = render("--set", "database.sqlite.existingClaim=" + name)
        self.assertFalse(resources(objects, "PersistentVolumeClaim"))
        app = workloads(objects)["dashboard"]
        spec = pod(app)
        self.assertEqual(spec["volumes"][0]["persistentVolumeClaim"]["claimName"], name)
        self.assertEqual(environment(app)["RETENTION_DAYS"], "0")
        for key in ("runAsUser", "runAsGroup", "fsGroup"):
            self.assertEqual(spec["securityContext"][key], 1001)
        check, = spec["initContainers"]
        self.assertEqual(check["image"], spec["containers"][0]["image"])
        self.assertTrue(check["volumeMounts"][0]["readOnly"])
        self.assertIn("boost-metrics.db", check["args"][0])

    def test_upgrade_checks_existing_database(self):
        app = workloads(render("--is-upgrade"))["dashboard"]
        self.assertTrue(pod(app)["initContainers"][0]["volumeMounts"][0]["readOnly"])

    def test_openshift_leaves_identity_to_scc(self):
        for args in [(), POSTGRES, ("--set", "database.sqlite.existingClaim=retained")]:
            objects = render(*args, profile="openshift")
            for claim in resources(objects, "PersistentVolumeClaim").values():
                self.assertNotIn("kube-startup-cpu-dashboard/sqlite-id", claim["metadata"]["annotations"])
            for app in workloads(objects).values():
                spec = pod(app)
                for item in [spec, *spec["containers"], *spec.get("initContainers", [])]:
                    for key in ("runAsUser", "runAsGroup", "fsGroup", "fsGroupChangePolicy"):
                        self.assertNotIn(key, item["securityContext"])

    def test_postgres_uses_external_secret_and_rolling_updates(self):
        objects = render(*POSTGRES)
        app = workloads(objects)["dashboard"]
        self.assertGreaterEqual(app["replicas"], 2)
        self.assertEqual(pod(app)["securityContext"]["runAsUser"], 65532)
        self.assertEqual(pod(app)["securityContext"]["runAsGroup"], 65532)
        self.assertNotIn("fsGroup", pod(app)["securityContext"])
        self.assertEqual(app["strategy"]["type"], "RollingUpdate")
        self.assertEqual(app["strategy"]["rollingUpdate"]["maxUnavailable"], 0)
        self.assertFalse(resources(objects, "PersistentVolumeClaim"))
        self.assertFalse(resources(objects, "Secret"))
        self.assertFalse(any("persistentVolumeClaim" in v for v in pod(app)["volumes"]))
        env = environment(app)
        self.assertEqual(env["REQUIRE_POSTGRES"], "true")
        self.assertEqual(env["DATABASE_URL"]["secretKeyRef"],
                         {"name": "external-db", "key": "DATABASE_URL"})
        self.assertEqual(env["RETENTION_DAYS"], "0")

    def test_separate_controller_namespace(self):
        objects = render("--set", "controller.namespace=booster")
        apps = workloads(objects)
        self.assertEqual(environment(apps["ingester"])["KSCB_NAMESPACE"], "booster")
        roles = resources(objects, "Role")
        for binding in resources(objects, "RoleBinding").values():
            role = roles[binding["roleRef"]["name"]]
            self.assertEqual(binding["subjects"][0]["namespace"], NAMESPACE)
            self.assertEqual(binding["subjects"][0]["name"], pod(apps["ingester"])["serviceAccountName"])
            scope = "booster" if any("pods/log" in rule["resources"] for rule in role["rules"]) else NAMESPACE
            self.assertEqual(role["metadata"]["namespace"], scope)
            self.assertEqual(binding["metadata"]["namespace"], scope)

    def test_invalid_storage_options_are_rejected(self):
        for options in ("database.mode=postgres", "database.mode=other",
                        "database.mode=postgres,database.postgres.existingSecret=db,database.postgres.replicas=1",
                        "database.mode=postgres,database.postgres.existingSecret=db,database.sqlite.existingClaim=pvc",
                        "dashboard.env.DATABASE_URL=unsafe", "dashboard.env.DATA_DIR=/tmp"):
            with self.subTest(options=options):
                self.assertTrue(render("--set", options, reject=True))

    def test_optional_exposure_paths(self):
        route = render(profile="openshift-route")
        proxy = resources(route, "Route")["startup-boost-dashboard"]["spec"]["to"]["name"]
        self.assertEqual(resources(route, "Service")[proxy]["spec"]["ports"][0]["targetPort"],
                         "oauth-proxy")
        self.assertEqual(pod(workloads(route)["dashboard"])["containers"][1]["name"], "oauth2-proxy")
        istio = render(profile="istio")
        self.assertFalse(resources(istio, "Route"))
        self.assertTrue(resources(istio, "AuthorizationPolicy"))
        self.assertTrue(resources(istio, "VirtualService"))


class StorageChecks(unittest.TestCase):
    """Feed synthetic API results to the actual preflight template, offline."""

    claim = "data-startup-boost-dashboard-0"
    reuse = ("--set", "database.sqlite.existingClaim=" + claim)

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.chart = Path(directory.name) / CHART.name
        shutil.copytree(CHART, self.chart)
        (self.chart / "templates" / "fixtures.yaml").write_text(
            '{{- $state := .Files.Get "state.json" | fromJson -}}\n'
            '{{- $_ := set $state "root" . -}}\n'
            '{{- include "metrics.checkStorage" $state -}}\n', encoding="utf-8")
        self.pvc = {
            "metadata": {"name": self.claim},
            "spec": {"accessModes": ["ReadWriteOnce"], "volumeMode": "Filesystem"},
            "status": {"phase": "Bound"},
        }

    def check(self, *args, error=None, **state):
        (self.chart / "state.json").write_text(json.dumps(state), encoding="utf-8")
        result = render(*args, chart=self.chart, reject=bool(error))
        if error:
            self.assertIn(error, result)

    def test_legacy_statefulset_must_be_stopped_and_its_claim_reused(self):
        legacy = {"spec": {"replicas": 1}, "status": {"replicas": 1}}
        self.check(*self.reuse, legacy=legacy, claims=[self.pvc], error="still running")
        legacy["spec"]["replicas"] = 0
        self.check(*self.reuse, legacy=legacy, claims=[self.pvc], error="still running")
        legacy["status"]["replicas"] = 0
        self.check(legacy=legacy, claims=[self.pvc], error="Legacy StatefulSet")
        self.check(*self.reuse, legacy=legacy, claims=[self.pvc])

    def test_refuse_missing_retained_or_incompatible_storage(self):
        self.check(*self.reuse, error="is missing")
        self.check(claims=[self.pvc], error="Legacy database")
        self.pvc["spec"]["accessModes"] = ["ReadWriteMany"]
        self.check(*self.reuse, claims=[self.pvc], error="Bound filesystem claim")
        self.pvc["metadata"]["name"] = RELEASE + "-sqlite"
        self.check(claims=[self.pvc], error="Retained dashboard PVC")

    def test_other_pod_still_mounts_claim(self):
        writer = {"metadata": {"name": "old-writer"}, "status": {"phase": "Running"},
                  "spec": {"volumes": [{"persistentVolumeClaim": {"claimName": self.claim}}]}}
        self.check(*self.reuse, claims=[self.pvc], pods=[writer], error="still mounts")

    def test_protect_database_selection_and_retention_on_upgrade(self):
        old = resources(render("--set", "dashboard.retentionDays=0"), "Deployment")[RELEASE + "-dashboard"]
        self.pvc["metadata"]["name"] = RELEASE + "-sqlite"
        self.pvc["metadata"]["annotations"] = {"kube-startup-cpu-dashboard/sqlite-id": "65532"}
        self.check("--is-upgrade", deployed=old, claims=[self.pvc], error="retentionDays")
        self.check("--is-upgrade", *POSTGRES, deployed=old, error="Cannot change")
        self.check("--is-upgrade", "--set", "dashboard.retentionDays=0", deployed=old,
                   error="is missing")
        self.check("--is-upgrade", "--set", "dashboard.retentionDays=0", deployed=old,
                   claims=[self.pvc])

    def test_sqlite_upgrade_preserves_volume_owner(self):
        old = resources(render(), "Deployment")[RELEASE + "-dashboard"]
        self.pvc["metadata"]["name"] = RELEASE + "-sqlite"
        args = dict(deployed=old, claims=[self.pvc])
        self.check("--is-upgrade", **args, error="identity differs")
        for key in ("runAsUser", "runAsGroup", "fsGroup"):
            pod(old["spec"])["securityContext"][key] = 1001
        self.check("--is-upgrade", **args)
        key = "kube-startup-cpu-dashboard/sqlite-id"
        self.pvc["metadata"]["annotations"] = {key: "1001"}
        self.check("--is-upgrade", **args)
        self.pvc["metadata"]["annotations"][key] = "0"
        self.check("--is-upgrade", **args, error="Unexpected SQLite PVC identity")

    def test_pre_rename_storage_annotations(self):
        old = resources(render(), "Deployment")[RELEASE + "-dashboard"]
        annotations = old["metadata"]["annotations"]
        annotations["kube-startup-cpu-metrics/storage"] = annotations.pop("kube-startup-cpu-dashboard/storage")
        self.pvc["metadata"].update(name=RELEASE + "-sqlite", annotations={"kube-startup-cpu-metrics/sqlite-id": "65532"})
        self.check("--is-upgrade", deployed=old, claims=[self.pvc])
        self.pvc["metadata"]["annotations"]["kube-startup-cpu-dashboard/sqlite-id"] = "1001"
        self.check("--is-upgrade", deployed=old, claims=[self.pvc], error="Conflicting database annotations")

    def test_preserve_legacy_postgres_secret(self):
        old = resources(render(*POSTGRES), "Deployment")[RELEASE + "-dashboard"]
        old["spec"]["replicas"] = 0
        self.check(legacyPG=old, error="previous PostgreSQL dashboard")
        self.check("--set", "database.mode=postgres,database.postgres.existingSecret=other",
                   legacyPG=old, error="original DATABASE_URL Secret")
        self.check(*POSTGRES, legacyPG=old)


if __name__ == "__main__":
    unittest.main()
