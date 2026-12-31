"""Define model recipes and check that their calculation steps can run in EOlab."""

from importlib.resources import files
from types import MappingProxyType
from typing import Annotated, Any, Literal, Mapping, Self

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SerializeAsAny,
    StrictBool,
    ValidationError,
    ValidationInfo,
    field_serializer,
    field_validator,
    model_validator,
)

from eolab_app.processing.model_yaml import (
    compute_document_checksum,
    export_yaml,
    parse_yaml,
)
from eolab_app.processing.models import ProcessingError
from eolab_app.processing.model_operations import OPERATIONS
from eolab_app.processing.model_result_contracts import PRIMARY_RESULT_FORMATS
from eolab_app.processing.raster_expression import compile_expression, walk

Name = Annotated[str, Field(strict=True, pattern=r"^[a-z][a-z0-9_-]{0,63}$")]
Version = Annotated[
    str,
    Field(strict=True, max_length=32, pattern=r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$"),
]
Label = Annotated[str, Field(strict=True, min_length=1, max_length=80)]
ChoiceValue = Annotated[str, Field(strict=True, min_length=1, max_length=128)]
Number = Annotated[float, Field(strict=True, allow_inf_nan=False)]


class ModelSchema(BaseModel):
    """Base schema for model recipes and run data.

    Unknown fields are rejected so misspelled settings cannot be silently ignored.
    Fields cannot be reassigned after validation; recipes also make their nested
    input, parameter and output mappings read-only.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)


class VectorFieldDefinition(ModelSchema):
    """Describe one required attribute picker in a vector model input.

    Attributes:
        label: User-facing purpose of the chosen source attribute.
        kind: Numeric attributes only, or scalar string/numeric/boolean attributes.
            The source's admitted metadata supplies the available choices.
    """

    label: Label
    kind: Literal["scalar", "numeric"]


class ModelInput(ModelSchema):
    """Describe a model's dataset or analysis-area chooser and its accepted values.

    The type determines which inputs the model accepts, and the label names the
    input in model setup. Each run supplies the selected data or area.
    Vector inputs may declare named attribute pickers whose roles belong to the
    selected operation. Omitting fields and rows makes a source-only chooser.

    Attributes:
        type: Registered input type, including the literal string "vector".
        label: User-facing input name.
        geometry: Optional point or polygon restriction for a vector chooser.
        emptyChoiceLabel: Opt an optional vector into the standard field picker
            and name its empty choice. Without it the operation defines the input
            format. Choosing the empty option saves JSON null.
        fields: Required vector attributes, keyed by recipe-defined role names.
        rows: Optional repeatable attribute and choice pickers for the same source.
    """

    type: Name
    label: Label
    geometry: Literal["point", "polygon"] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    emptyChoiceLabel: Label | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    fields: Mapping[Name, VectorFieldDefinition] = Field(
        default_factory=dict, validate_default=True, exclude_if=lambda value: not value
    )
    rows: "VectorInputRows | None" = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @field_validator("fields", mode="after")
    @classmethod
    def freeze_fields(
        cls, value: Mapping[str, VectorFieldDefinition]
    ) -> Mapping[str, VectorFieldDefinition]:
        """Keep the captured recipe's field declarations immutable.

        Args:
            value: Validated role names and attribute picker definitions.

        Returns:
            A read-only mapping with the same declarations.
        """
        return MappingProxyType(dict(value))

    @field_serializer("fields")
    def serialize_fields(
        self, value: Mapping[str, VectorFieldDefinition]
    ) -> dict[str, Any]:
        """Include configured role labels and kinds in recipe JSON and YAML.

        Args:
            value: Immutable field declarations for this input.

        Returns:
            JSON-compatible declarations with their original role names.
        """
        return {name: field.model_dump(mode="json") for name, field in value.items()}

    @model_validator(mode="after")
    def check_vector_configuration(self) -> Self:
        """Check vector picker settings, including the meaning of an empty choice.

        Returns:
            This input after checking which settings its type permits.

        Raises:
            ValueError: If the input declares settings unavailable to its picker.
        """
        if self.emptyChoiceLabel is not None:
            if self.type != "optional_vector":
                raise ValueError("Only optional vectors may name an empty choice")
        elif self.type != "vector" and self.model_fields_set.intersection(
            {"geometry", "fields", "rows"}
        ):
            raise ValueError(
                "Only vector inputs may configure geometry, fields or rows"
            )
        return self


class NumericParameter(ModelSchema):
    """A numeric model setting with a label, unit, minimum and default value.

    An ``optional_number`` may default to None. Every non-null value must meet
    either the inclusive minimum or the exclusive minimum declared by the recipe.
    """

    type: Literal["number", "optional_number"]
    label: Label
    unit: Annotated[str, Field(strict=True, min_length=1, max_length=32)]
    minimum: Number | None = None
    exclusiveMinimum: Number | None = None
    default: Number | None

    @model_validator(mode="after")
    def check_default(self) -> Self:
        """Check that the parameter has one minimum and a valid default.

        Returns:
            This parameter after checking its minimum and default.

        Raises:
            ValueError: If both or neither minimum is supplied, or the default is invalid.
        """
        if (self.minimum is None) == (self.exclusiveMinimum is None):
            raise ValueError("Declare exactly one lower bound")
        self.validate_value(self.default)
        return self

    def validate_value(self, value: float | None) -> None:
        """Check whether a number is allowed for this parameter.

        Args:
            value: A finite number, or None for an optional parameter.

        Raises:
            ValueError: If a required value is missing or a number is below the minimum.
        """
        if value is None:
            if self.type != "optional_number":
                raise ValueError("A number is required")
        elif (self.minimum is not None and value < self.minimum) or (
            self.exclusiveMinimum is not None and value <= self.exclusiveMinimum
        ):
            raise ValueError("Value is below the declared bound")


class ParameterChoice(ModelSchema):
    """Name one recipe-defined value offered by a dropdown setting.

    Attributes:
        value: Stable string passed to the operation and recorded with the run.
        label: User-facing description shown in setup and saved-run details.
    """

    value: ChoiceValue
    label: Label


class ChoiceParameter(ModelSchema):
    """Restrict a model setting to the named values declared by its recipe.

    Attributes:
        type: The literal string "choice", selecting a dropdown control.
        label: User-facing name of the setting.
        choices: Immutable, ordered choices with distinct stored values.
        default: Choice used when the submission omits this setting.
    """

    type: Literal["choice"]
    label: Label
    choices: Annotated[tuple[ParameterChoice, ...], Field(min_length=1)]
    default: ChoiceValue

    @model_validator(mode="after")
    def check_choices(self) -> Self:
        """Require distinct choices and a default belonging to the declared list.

        Returns:
            This validated setting, also used to check captured run values.

        Raises:
            ValueError: If choices repeat a value or omit the default value.
        """
        values = [choice.value for choice in self.choices]
        if len(set(values)) != len(values):
            raise ValueError("Choice values must be distinct")
        if self.default not in values:
            raise ValueError("Choose one of the declared values")
        return self


class VectorInputRows(ModelSchema):
    """Configure repeatable attribute and choice pickers for one vector source.

    Each captured row must supply the declared field roles and choice parameters.
    At least one row is required when this configuration is present. Row count has
    no configured maximum, and rows cannot contain another repeatable input.

    Attributes:
        label: User-facing name for the collection of rows.
        itemLabel: User-facing name for one row, used by add and remove controls.
        fields: At least one source-attribute picker, keyed by operation-defined role.
        parameters: Choice settings belonging to each row, or an empty mapping.
    """

    label: Label
    itemLabel: Label
    fields: Mapping[Name, VectorFieldDefinition] = Field(min_length=1)
    parameters: Mapping[Name, ChoiceParameter]

    @field_validator("fields", "parameters", mode="after")
    @classmethod
    def freeze_declarations(cls, value: Mapping[str, Any]) -> Mapping[str, Any]:
        """Keep the row's recipe-owned picker declarations immutable.

        Args:
            value: Validated attribute or choice declarations keyed by role.

        Returns:
            A read-only copy preserving declaration order.
        """
        return MappingProxyType(dict(value))

    @field_serializer("fields", "parameters")
    def serialize_declarations(self, value: Mapping[str, Any]) -> dict[str, Any]:
        """Include row picker declarations in exported recipe JSON and YAML.

        Args:
            value: Immutable attribute or choice declarations for each row.

        Returns:
            JSON-compatible definitions keyed by their original role names.
        """
        return {name: item.model_dump(mode="json") for name, item in value.items()}


class SummaryExpressionParameter(ModelSchema):
    """A raster-summary formula setting, such as ``sum(a)`` or ``mean(a)``.

    The letter ``a`` refers to the run's raster. Formulas must produce a summary
    for an area; ``pixelValue`` is excluded because these models have no point input.
    """

    type: Literal["summary_expression"]
    label: Label
    alias: Literal["a"]
    grammar: Literal["eolab.scalar/v1"]
    default: Annotated[str, Field(strict=True, min_length=1, max_length=4096)]

    @model_validator(mode="after")
    def check_default(self) -> Self:
        """Check that the default formula is a supported area summary.

        Returns:
            This parameter after validating its default formula.

        Raises:
            ValueError: If the formula is invalid or requires a clicked point.
        """
        try:
            tree = compile_expression(self.default, self.alias)
        except ProcessingError as error:
            raise ValueError(error.detail) from error
        if any(node.op == "pixelValue" for node in walk(tree)):
            raise ValueError("This model has no point binding for pixelValue")
        return self


class BooleanParameter(ModelSchema):
    """Offer a checkbox whose checked and unchecked states are saved as booleans.

    Attributes:
        type: The literal string "boolean", selecting a native checkbox.
        label: User-facing name in setup and in saved runs.
        default: Value used when a submission omits this setting.
    """

    type: Literal["boolean"]
    label: Label
    default: StrictBool


Parameter = Annotated[
    NumericParameter | ChoiceParameter | SummaryExpressionParameter | BooleanParameter,
    Field(discriminator="type"),
]


class InputBinding(ModelSchema):
    """Choose which model input supplies an argument to a calculation step.

    For example, ``input: population`` passes the dataset selected for the model's
    ``population`` input to the operation argument containing this binding.
    """

    input: Name


class ParameterBinding(ModelSchema):
    """Choose which model parameter supplies an argument to a calculation step.

    The run uses the user's value, or the recipe's default when it is omitted.
    """

    parameter: Name


class FixedInputBinding(ModelSchema):
    """Supply an operation-owned input value directly from Model YAML.

    The selected operation defines the schema for each argument that accepts a
    fixed value. The model author supplies it once in the recipe.
    """

    value: SerializeAsAny[BaseModel]


class ModelStep(ModelSchema):
    """A calculation in a model, naming the operation and its arguments.

    For example, a summary step runs ``raster.aggregate.v1`` with the model's
    raster and area inputs and its summary-formula parameter. The bindings map
    those model inputs and parameters to the operation's argument names. Fixed
    bindings supply values validated by the operation's own input schemas.
    """

    model_config = ConfigDict(revalidate_instances="always")

    id: Name
    operation: Annotated[str, Field(strict=True, pattern=r"^[a-z][a-z0-9_.-]{0,127}$")]
    inputs: Mapping[Name, InputBinding | FixedInputBinding] = Field(max_length=16)
    parameters: Mapping[Name, ParameterBinding] = Field(max_length=32)

    @field_validator("inputs", mode="before")
    @classmethod
    def parse_fixed_inputs(cls, value: Any, info: ValidationInfo) -> Any:
        """Validate fixed argument values with the selected operation's schemas.

        Args:
            value: Raw bindings or previously parsed input-binding instances.
            info: Validated step fields, including its operation identifier.

        Returns:
            Bindings whose fixed values use the operation's registered models.

        Raises:
            ValueError: If a fixed argument is unsupported or its binding is malformed.
            ValidationError: If a fixed value violates its operation-owned schema.
        """
        if not isinstance(value, Mapping):
            return value
        operation = OPERATIONS.get(info.data.get("operation"))
        schemas = dict(operation.fixed_input_models) if operation else {}
        bindings = {}
        for name, binding in value.items():
            if isinstance(binding, FixedInputBinding):
                data = binding.model_dump(mode="json", by_alias=True)
            else:
                data = binding
            if isinstance(data, Mapping) and "value" in data:
                if set(data) != {"value"} or name not in schemas:
                    raise ValueError("The operation does not support this fixed input")
                fixed_value = data["value"]
                if isinstance(fixed_value, BaseModel):
                    fixed_value = fixed_value.model_dump(mode="json", by_alias=True)
                binding = FixedInputBinding(
                    value=schemas[name].model_validate(fixed_value)
                )
            bindings[name] = binding
        return bindings

    @field_validator("inputs", "parameters", mode="after")
    @classmethod
    def freeze_bindings(cls, value: Mapping[str, Any]) -> Mapping[str, Any]:
        """Prevent changes to a step's input and parameter assignments.

        Args:
            value: Validated mapping from operation arguments to model inputs or parameters.

        Returns:
            A read-only copy of the mapping.
        """
        return MappingProxyType(dict(value))

    @field_serializer("inputs", "parameters")
    def serialize_bindings(self, value: Mapping[str, Any]) -> dict[str, Any]:
        """Convert a step's argument assignments to dictionaries for JSON or YAML.

        Args:
            value: The step's input or parameter assignments.

        Returns:
            A dictionary preserving the argument names and their references.
        """
        return {
            key: item.model_dump(mode="json", by_alias=True)
            for key, item in value.items()
        }


class ModelOutput(ModelSchema):
    """Describe a result or intermediate output produced by a model step.

    ``source`` names the step and output, such as ``calculate.statistics``.
    ``presentation`` selects a map, table or download; ``role`` distinguishes
    final results from intermediate outputs. This describes an output, while a
    particular run creates its files and download links. Optional ``type`` must
    match the registered operation; ``label`` names the result in the UI. Omitting
    them uses the operation contract's defaults, preserving earlier recipes.
    """

    source: Annotated[
        str,
        Field(strict=True, pattern=r"^[a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_-]{0,63}$"),
    ]
    role: Literal["result", "intermediate"]
    presentation: Literal["map", "table", "download"]
    saveEligible: bool = Field(strict=True)
    type: (
        Literal["statistics", "raster", "vector", "timeSeries", "featureTable"] | None
    ) = None
    label: Label | None = None


class ModelDefinition(ModelSchema):
    """A reusable analysis recipe with inputs, parameters, a step and outputs.

    The ID and version identify the recipe. Fixed operation inputs belong to
    its step bindings; user dataset selections and parameter values belong to
    individual runs. EOlab currently executes one calculation step per recipe.
    """

    schema_version: Literal["eolab.model/v1"] = Field(alias="schema")
    id: Name
    version: Version
    title: Label
    description: Annotated[str, Field(strict=True, min_length=1, max_length=2048)]
    inputs: Mapping[Name, ModelInput] = Field(min_length=1, max_length=16)
    parameters: Mapping[Name, Parameter] = Field(max_length=32)
    steps: tuple[ModelStep, ...] = Field(min_length=1, max_length=1)
    outputs: Mapping[Name, ModelOutput] = Field(min_length=1, max_length=32)
    executionProfile: Name

    @field_validator("inputs", "parameters", "outputs", mode="after")
    @classmethod
    def freeze_declarations(cls, value: Mapping[str, Any]) -> Mapping[str, Any]:
        """Prevent changes to the recipe's inputs, parameters and output descriptions.

        Args:
            value: Validated named inputs, parameters or outputs.

        Returns:
            A read-only copy of those descriptions.
        """
        return MappingProxyType(dict(value))

    @field_serializer("inputs", "parameters", "outputs")
    def serialize_declarations(self, value: Mapping[str, Any]) -> dict[str, Any]:
        """Convert named inputs, parameters or outputs to their JSON and YAML form.

        Args:
            value: The recipe's read-only input, parameter or output mapping.

        Returns:
            Dictionaries preserving explicit null defaults and omitting unset fields.
        """
        return {
            key: item.model_dump(mode="json", exclude_unset=True)
            for key, item in value.items()
        }

    @model_validator(mode="after")
    def check_references(self) -> Self:
        """Check that step arguments and outputs refer to names in this recipe.

        Returns:
            This recipe after checking its input, parameter and step references.

        Raises:
            ValueError: If an argument references an unknown input or parameter, or an
                output references an unknown step.
        """
        step = self.steps[0]
        if any(
            item.input not in self.inputs
            for item in step.inputs.values()
            if isinstance(item, InputBinding)
        ):
            raise ValueError("Unknown input reference")
        if any(
            item.parameter not in self.parameters for item in step.parameters.values()
        ):
            raise ValueError("Unknown parameter reference")
        if any(item.source.split(".")[0] != step.id for item in self.outputs.values()):
            raise ValueError("Unknown output step")
        return self

    def to_document(self) -> dict[str, Any]:
        """Return the recipe as a dictionary for YAML export and checksum calculation.

        Returns:
            A new JSON-compatible dictionary using the published recipe field names.
        """
        return self.model_dump(
            mode="json", by_alias=True, include=set(ModelDefinition.model_fields)
        )

    @property
    def digest(self) -> str:
        """Return the recipe's SHA-256 checksum, independent of YAML formatting."""
        return compute_document_checksum(self.to_document())


def validate_operation(definition: ModelDefinition) -> None:
    """Check that EOlab can execute the operation described by a model recipe.

    Args:
        definition: A recipe whose internal references have already been validated.

    Raises:
        ProcessingError: If the operation is unavailable or its arguments, outputs
            or execution profile do not match the installed implementation, or
            its primary output has no supported model-result response type, or
            its primary-source callback and input declaration disagree.
    """
    step = definition.steps[0]
    contract = OPERATIONS.get(step.operation)
    valid = contract is not None
    if contract is not None:
        for roles in contract.vector_picker_roles:
            binding = step.inputs.get(roles.argument)
            if not isinstance(binding, InputBinding):
                raise ProcessingError(
                    "unsupported_model_operation",
                    f"The operation requires a vector picker for {roles.argument}.",
                )
            source = definition.inputs[binding.input]
            rows = source.rows
            for location, required, declared in (
                ("fields", roles.fields, source.fields),
                ("rows.fields", roles.row_fields, rows.fields if rows else {}),
                (
                    "rows.parameters",
                    roles.row_parameters,
                    rows.parameters if rows else {},
                ),
            ):
                for role in required:
                    if role not in declared:
                        raise ProcessingError(
                            "unsupported_model_operation",
                            f"The operation requires the picker inputs.{binding.input}.{location}.{role}.",
                        )
        outputs = {
            item.name: item for item in (contract.output, *contract.additional_outputs)
        }
        requested = [
            output.source.split(".")[1] for output in definition.outputs.values()
        ]
        valid = (
            {
                name: (
                    dict(contract.inputs).get(name)
                    if isinstance(item, FixedInputBinding)
                    else definition.inputs[item.input].type
                )
                for name, item in step.inputs.items()
            }
            == dict(contract.inputs)
            and all(
                name in dict(contract.fixed_input_models)
                for name, item in step.inputs.items()
                if isinstance(item, FixedInputBinding)
            )
            and (contract.source is None) == (contract.primary_input is None)
            and (
                contract.primary_input is None
                or isinstance(step.inputs.get(contract.primary_input), InputBinding)
            )
            and {
                name: definition.parameters[item.parameter].type
                for name, item in step.parameters.items()
            }
            == {
                name: kind
                for name, kind in contract.parameters
                if name in step.parameters or name not in contract.optional_parameters
            }
            and (contract.output.kind, contract.output.media_type, contract.output.presentation)
            in PRIMARY_RESULT_FORMATS
            and contract.output.name in requested
            and len(set(requested)) == len(requested)
            and "provenance" not in definition.outputs
            and definition.executionProfile == contract.execution_profile
            and {
                item.input
                for item in step.inputs.values()
                if isinstance(item, InputBinding)
            }
            == set(definition.inputs)
            and {item.parameter for item in step.parameters.values()}
            == set(definition.parameters)
            and all(
                output.source.split(".")[1] in outputs
                and output.role == outputs[output.source.split(".")[1]].role
                and output.type in (None, outputs[output.source.split(".")[1]].kind)
                and output.presentation
                == outputs[output.source.split(".")[1]].presentation
                for output in definition.outputs.values()
            )
        )
    if not valid:
        raise ProcessingError(
            "unsupported_model_operation",
            "The definition does not match an installed operation contract.",
        )


class ModelRegistry:
    """Installed model definitions indexed by model ID and version."""

    def __init__(
        self,
        definitions: tuple[ModelDefinition, ...],
        *,
        guidance: Mapping[tuple[str, str], str] | None = None,
    ) -> None:
        """Build a read-only library of valid, executable model recipes.

        Args:
            definitions: Installed recipes, with no count limit.
            guidance: Optional instructions for the corresponding installed versions.

        Raises:
            ProcessingError: If recipes repeat an ID/version, require an unsupported
                operation, or cannot be exported as valid Model YAML.
        """
        entries = {}
        for definition in definitions:
            validate_operation(definition)
            key = (definition.id, definition.version)
            if key in entries:
                raise ProcessingError(
                    "invalid_model_library", "Duplicate model identity."
                )
            export_yaml(definition.to_document())
            entries[key] = definition
        self._entries = MappingProxyType(entries)
        self._guidance = MappingProxyType(dict(guidance or {}))

    @classmethod
    def from_documents(cls, documents: list[dict[str, Any]]) -> "ModelRegistry":
        """Separate installed usage notes from calculation inputs at admission.

        Args:
            documents: Parsed recipe files from the installation.

        Returns:
            A registry with guidance bound to the ID and version in each file.
            Editing guidance leaves exported model YAML and checksums unchanged.

        Raises:
            ValueError: A recipe or its guidance is invalid.
            ProcessingError: A recipe is duplicated or unsupported.
        """
        definitions = []
        guidance = {}
        for document in documents:
            fields = document.copy()
            notes = fields.pop("guidance", None)
            recipe = ModelDefinition.model_validate(fields)
            if notes is not None:
                if not isinstance(notes, str) or not notes.strip():
                    raise ValueError("Tool guidance must be nonempty text.")
                guidance[recipe.id, recipe.version] = notes
            definitions.append(recipe)
        return cls(tuple(definitions), guidance=guidance)

    @classmethod
    def load_installed(cls) -> "ModelRegistry":
        """Load all Model YAML files packaged in EOlab's recipes directory.

        Returns:
            A registry containing every installed recipe, checked before use.

        Raises:
            ProcessingError: If recipes are missing, invalid, duplicated or unsupported.
        """
        try:
            paths = sorted(
                files("eolab_app.processing").joinpath("recipes").iterdir(),
                key=lambda item: item.name,
            )
            documents = [
                parse_yaml(path.read_bytes())
                for path in paths
                if path.name.endswith(".yaml")
            ]
            if not documents:
                raise ValueError("No installed models")
            return cls.from_documents(documents)
        except (OSError, ValidationError, ValueError) as error:
            raise ProcessingError(
                "invalid_model_library",
                "Installed model definitions are missing or invalid.",
                503,
            ) from error

    def get(self, identifier: str, version: str) -> ModelDefinition:
        """Look up an installed model by its ID and version.

        Args:
            identifier: Model ID returned by discovery.
            version: The requested model version, such as ``1.0.0``.

        Returns:
            The matching model definition.

        Raises:
            ProcessingError: If that model version is not installed.
        """
        try:
            return self._entries[(identifier, version)]
        except KeyError as error:
            raise ProcessingError(
                "model_unavailable", "This model version is not installed.", 404
            ) from error

    def list_models(self, *, include_guidance: bool = False) -> list[dict[str, Any]]:
        """Return all installed recipes with the information needed for model setup.

        Args:
            include_guidance: Include the installed version's optional usage notes
                for the tool directory. Calculation documents omit them.

        Returns:
            Definitions and their checksums, sorted by model ID and version.
        """
        models = []
        for key, item in sorted(self._entries.items()):
            model = {**item.to_document(), "definitionSha256": item.digest}
            if include_guidance and key in self._guidance:
                model["guidance"] = self._guidance[key]
            models.append(model)
        return models
