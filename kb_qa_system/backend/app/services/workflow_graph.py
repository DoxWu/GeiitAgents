"""Graph invariants shared by organization template creation and update."""
from graphlib import CycleError, TopologicalSorter

from fastapi import HTTPException

from app.schemas.agent import AgentSpec
from app.schemas.capability import FunctionSpec

MODEL_KINDS = {"agent", "agent_condition", "generate_document", "loop"}
NODE_KINDS = MODEL_KINDS | {
    "trigger", "condition", "function", "input_image", "input_document", "input_table",
    "build_presentation", "export_file", "inspect_csv", "render_chart", "create_document",
}


def _branch(node: dict) -> bool:
    return node["kind"] in {"condition", "agent_condition"} or (
        node["kind"] == "function" and node.get("functionBranch") is True
    )


def _validate_ports(indexed: dict, links: set) -> None:
    contracts = {}
    for position, (key, node) in enumerate(indexed.items(), 1):
        kind = node["kind"]
        if kind not in {"agent", "agent_condition", "function"}:
            if "bindings" in node:
                raise HTTPException(422, {"code": "invalid_workflow_bindings", "node": position})
            continue
        try:
            if kind == "function":
                contract = FunctionSpec.model_validate(node["fn"])
                if (type(node.get("functionBranch")) is not bool or not contract.name.strip()
                        or not contract.code.strip()):
                    raise ValueError
            else:
                agent = node["agent"]
                contract = AgentSpec.model_validate({k: v for k, v in agent.items() if k not in {"id", "sharedId"}})
                if len({r.id for r in contract.capabilities}) != len(contract.capabilities):
                    raise ValueError
            inputs = {f.key: f for f in contract.input_fields}
            outputs = {f.key: f for f in contract.output_fields}
            if len(inputs) != len(contract.input_fields) or len(outputs) != len(contract.output_fields):
                raise ValueError
            if _branch(node) and ("decision" not in outputs or outputs["decision"].type != "boolean"
                                  or not outputs["decision"].required):
                raise ValueError
            contracts[key] = inputs, outputs
        except (ValueError, TypeError):
            raise HTTPException(422, {"code": "invalid_workflow_contract", "node": position}) from None

    for position, (key, node) in enumerate(indexed.items(), 1):
        def invalid(code="invalid_workflow_bindings", index=position):
            raise HTTPException(422, {"code": code, "node": index})

        if "tablePort" in node:
            table = node["tablePort"]
            if (node["kind"] not in {"inspect_csv", "render_chart"} or not isinstance(table, dict)
                    or set(table) != {"nodeId", "path"} or not isinstance(table["nodeId"], str)
                    or not isinstance(table["path"], str) or len(table["path"]) > 240
                    or (table["nodeId"], key) not in links):
                invalid("invalid_workflow_table_source")
        if key not in contracts:
            continue
        inputs, _ = contracts[key]
        bindings = node.get("bindings")
        if not isinstance(bindings, dict) or bindings.keys() - inputs.keys():
            invalid()
        for name, field in inputs.items():
            if not field.required and name not in bindings:
                continue
            binding = bindings.get(name)
            if (not isinstance(binding, dict) or not isinstance(binding.get("value"), str)
                    or len(binding["value"]) > 50000 or set(binding) - {"source", "value", "field", "nodeId"}):
                invalid()
            source = binding.get("source")
            if source == "step":
                parent, output = binding.get("nodeId"), binding.get("field")
                if (not isinstance(parent, str) or not isinstance(output, str) or (parent, key) not in links
                        or parent not in contracts or output not in contracts[parent][1]
                        or contracts[parent][1][output].type != field.type):
                    invalid()
            elif ("nodeId" in binding or "field" in binding
                  or source != "literal" and (field.type != "string" or source not in ("csv", "previous", "reference"))
                  or field.type == "boolean" and binding["value"] not in ("true", "false")):
                invalid()


def validate_graph(nodes: list, edges: list) -> None:
    indexed = {}
    models = calls = 0
    for index, node in enumerate(nodes):
        def invalid(code="invalid_workflow_node", position=index):
            raise HTTPException(422, {"code": code, "node": position + 1})

        if not isinstance(node, dict):
            invalid()
        key, kind = node.get("id"), node.get("kind")
        if (not isinstance(key, str) or not key.strip() or len(key) > 200 or key in indexed
                or not isinstance(kind, str) or kind not in NODE_KINDS):
            invalid()
        if (kind in {"agent", "agent_condition"}) != ("agent" in node):
            invalid()
        if (kind == "function") != ("fn" in node) or ("capability" in node and kind != "function"):
            invalid()
        indexed[key] = node
        if kind not in MODEL_KINDS:
            continue
        models += 1
        if kind == "loop":
            loop = node.get("loop")
            count = loop.get("maxIterations") if isinstance(loop, dict) else None
            if type(count) is not int or not 1 <= count <= 5:
                invalid()
            calls += count
        else:
            agent = node.get("agent", {})
            caps = agent.get("capabilities", []) if isinstance(agent, dict) else None
            if not isinstance(caps, list) or any(not isinstance(r, dict) for r in caps):
                invalid()
            calls += 7 if any(r.get("kind") != "skill" for r in caps) else 1
        if models > 6 or calls > 30:
            invalid("workflow_model_budget_exceeded")

    graph = TopologicalSorter()
    seen = set()
    incoming = {}
    for index, edge in enumerate(edges):
        def invalid_edge(position=index):
            raise HTTPException(422, {"code": "invalid_workflow_edge", "edge": position + 1})

        if not isinstance(edge, dict) or set(edge) - {"from", "to", "when"}:
            invalid_edge()
        start, end, label = edge.get("from"), edge.get("to"), edge.get("when")
        if (not isinstance(start, str) or not isinstance(end, str) or start not in indexed or end not in indexed
                or start == end or ("when" in edge and label not in ("true", "false"))
                or (start, end, label) in seen):
            invalid_edge()
        source, target = indexed[start], indexed[end]
        branch = _branch(source)
        if branch != ("when" in edge) or target["kind"] == "trigger":
            invalid_edge()
        table = target.get("tablePort")
        data = not branch and (source["kind"].startswith("input_")
                               or isinstance(table, dict) and table.get("nodeId") == start)
        if not data and incoming.setdefault(end, branch) != branch:
            invalid_edge()
        graph.add(end, start)
        seen.add((start, end, label))
    try:
        graph.prepare()
    except CycleError:
        raise HTTPException(422, "workflow_cycle") from None
    _validate_ports(indexed, {(start, end) for start, end, _ in seen})
