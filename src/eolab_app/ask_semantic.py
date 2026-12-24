"""Rank public Catalog records with sparse concept vectors local to one Ask turn."""

from collections import defaultdict
from collections.abc import Iterable, Sequence
from math import sqrt
import re

# Equivalent terms share a dimension. Broader questions expand only at query
# time so two unrelated hazards do not match simply by belonging to one topic.
_EQUIVALENTS = {
    "flood": (
        "floods",
        "flooded",
        "flooding",
        "inundation",
        "inundated",
        "fluvial flooding",
    ),
    "wildfire": (
        "wildfires",
        "fire",
        "fires",
        "bushfire",
        "burned area",
        "burnt area",
        "burning",
        "forest fire",
        "area burned",
        "burn scars",
    ),
    "earthquake": ("earthquakes", "seismic", "seismicity", "ground shaking"),
    "volcano": ("volcanoes", "volcanic", "eruption", "eruptions"),
    "heat": ("heatwave", "heatwaves", "heat wave", "extreme heat"),
    "heat map": ("heatmap", "heat maps", "heatmaps"),
    "risk": ("risks", "hazard", "hazards"),
    "cyclone": ("cyclones", "hurricane", "hurricanes", "typhoon", "tropical storm"),
    "landslide": ("landslides", "slope failure", "mass movement"),
    "drought": ("droughts", "rainfall deficit", "precipitation deficit"),
    "crop": ("crops", "cropland", "crop production", "crop yield", "agriculture"),
    "irrigation": ("irrigated", "irrigated area"),
    "pollution": ("water quality", "contamination", "pollutants"),
    "water availability": ("water supply", "streamflow", "river discharge", "runoff"),
    "water demand": ("water withdrawal", "water consumption", "water use"),
    "disaster risk": (
        "disaster risks",
        "natural hazards",
        "disasters",
        "natural disaster",
    ),
    "food security": ("food insecurity", "food supply"),
    "water security": ("water insecurity", "water scarcity", "water stress"),
    "climate resilience": ("climate adaptation", "climate vulnerability"),
    "biodiversity threat": (
        "biodiversity risk",
        "threats to biodiversity",
        "risk to biodiversity",
        "species threat",
        "species risk",
        "threats to species",
        "risk to species",
    ),
    "wetland restoration": (
        "restore wetlands",
        "restoring wetlands",
        "restoration of wetlands",
    ),
    "wetland": ("wetlands",),
    "floodplain": ("floodplains",),
}
_CLIMATE_RISKS = (
    "flood",
    "wildfire",
    "heat",
    "cyclone",
    "drought",
    "exposure",
    "vulnerability",
)
_RELATED = {
    "disaster risk": (*_CLIMATE_RISKS, "earthquake", "volcano", "landslide"),
    "heat": ("wet bulb", "hottest day"),
    "food security": (
        "crop",
        "irrigation",
        "soil moisture",
        "drought",
        "market access",
    ),
    "water security": (
        "water availability",
        "water demand",
        "pollution",
        "drought",
        "seasonal variability",
    ),
    "climate resilience": (*_CLIMATE_RISKS, "adaptation", "ecosystem protection"),
    "biodiversity threat": (
        "human modification",
        "human footprint",
        "habitat loss",
        "forest loss",
        "tree cover loss",
        "deforestation",
        "habitat fragmentation",
        "forest fragmentation",
        "species richness",
        "biodiversity",
    ),
    "wetland restoration": (
        "wetland",
        "floodplain",
        "surface water",
        "hydroperiod",
        "hydric soil",
        "land cover",
    ),
}
_ALIASES = {
    phrase: concept
    for concept, aliases in _EQUIVALENTS.items()
    for phrase in (concept, *aliases)
}
_ALIASES.update({topic: topic for topics in _RELATED.values() for topic in topics})
_PHRASE_LENGTHS: dict[str, set[int]] = defaultdict(set)
for _phrase in _ALIASES:
    _words = _phrase.split()
    if len(_words) > 1:
        _PHRASE_LENGTHS[_words[0]].add(len(_words))
_WORDS = re.compile(r"[^\W_]+")
_COMMON = frozenset(
    "a an and are at by data dataset datasets for global in layer layers map maps of on or the to with worldwide".split()
)


def _concepts(text: str) -> set[str]:
    """Extract overlapping Catalog phrases and words outside those phrases.

    Args:
        text: A query or one public metadata field, including machine names
            such as burned_area_fraction.

    Returns:
        Canonical phrases and other informative words. Repeated mentions
        of a term within a record contribute only once.
    """
    words = _WORDS.findall(text.casefold())
    terms: set[str] = set()
    phrase_end = 0
    for index, word in enumerate(words):
        # A record about surface water quality describes both surface water
        # and water quality. Keep both phrases without matching "water" alone.
        for length in _PHRASE_LENGTHS.get(word, ()):
            end = index + length
            if end > len(words):
                continue
            phrase = " ".join(words[index:end])
            concept = _ALIASES.get(phrase) or _ALIASES.get(phrase.removesuffix("s"))
            if concept:
                terms.add(concept)
                phrase_end = max(phrase_end, end)
        if index >= phrase_end and word not in _COMMON and not word.isdecimal():
            terms.add(_ALIASES.get(word, word))
    return terms


class CatalogConceptIndex:
    """Index unit-length public text vectors by concept for one question.

    Only identifiers, term weights and keyword associations are kept. A record
    with N distinct concepts has weight 1/sqrt(N) in each dimension. Sparse
    postings let a query visit just the records sharing an active dimension.
    """

    def __init__(self) -> None:
        """Start an empty index with no terms from earlier questions."""
        self._postings: dict[str, dict[tuple[str, str], float]] = defaultdict(dict)
        self._companions: dict[str, list[set[str]]] = defaultdict(list)

    def add(
        self,
        identity: tuple[str, str],
        fields: Iterable[str],
        keyword_groups: Iterable[Sequence[str]],
    ) -> None:
        """Index one distinct public dataset and its authored keyword associations.

        Args:
            identity: Catalog collection and item ID.
            fields: Public descriptive text and measurements for this dataset.
            keyword_groups: Each Item or Asset supplies its own keywords.
                A whole keyword may suggest terms listed alongside it on the
                same source. Separate files do not imply an association.
        """
        terms = set()
        for field in fields:
            terms.update(_concepts(field))
        for keywords in keyword_groups:
            keyword_terms = set()
            for keyword in keywords:
                keyword_terms.update(_concepts(keyword))
            if len(keywords) > 1:
                for keyword in keywords:
                    self._companions[keyword.casefold().strip()].append(keyword_terms)
            terms.update(keyword_terms)
        if terms:
            weight = 1 / sqrt(len(terms))
            for term in terms:
                self._postings[term][identity] = weight

    def rank(
        self,
        queries: tuple[str, ...],
        collection: str | None,
        exclude: frozenset[tuple[str, str]],
    ) -> list[tuple[str, str]]:
        """Rank additional datasets by their best cosine similarity to a query.

        Args:
            queries: Alternative phrasings from one search.
            collection: Restrict suggestions to one dataset type when requested.
            exclude: Identities already returned by literal search.

        Returns:
            Distinct positive matches, strongest first with ties broken by
            Catalog identity. A recognized topic or one of its defined related
            concepts must match. For queries outside the vocabulary, any word
            or companion may match. Related concepts and companion keywords
            carry half the weight of a directly requested concept.
        """
        best: dict[tuple[str, str], float] = {}
        for query in queries:
            direct = _concepts(query)
            # Broad hazard requests cover the whole topic. A qualifier such as
            # "flood" should not pull every other risk into the suggestions.
            if direct == {"risk"}:
                direct.add("disaster risk")
            else:
                direct.discard("risk")
            topics = direct.intersection(_ALIASES)
            for term in direct:
                topics.update(_RELATED.get(term, ()))
            weights = dict.fromkeys(topics, 0.5)
            for companions in self._companions.get(query.casefold().strip(), ()):
                for term in companions:
                    weights[term] = 0.5
            weights.update(dict.fromkeys(direct, 1.0))
            length = sqrt(sum(weight * weight for weight in weights.values()))
            scores: dict[tuple[str, str], float] = defaultdict(float)
            # Score topics first so shared keywords like CMIP6 or modifiers
            # like "river" in "river flood" cannot add unrelated records.
            for term in sorted(weights, key=lambda word: (word not in topics, word)):
                for identity, weight in self._postings.get(term, {}).items():
                    if topics and term not in topics and identity not in scores:
                        continue
                    if identity not in exclude and (
                        collection is None or identity[0] == collection
                    ):
                        scores[identity] += weight * weights[term] / length
            for identity, score in scores.items():
                best[identity] = max(score, best.get(identity, 0.0))
        return sorted(best, key=lambda identity: (-best[identity], identity))
