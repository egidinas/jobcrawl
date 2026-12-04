"""Company nearest-neighbor network & Leiden clustering (jobcrawl.index.company_network)."""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from synthetic import HAVE_NUMPY, NUMPY_REASON, write_company_vectors
from jobcrawl.cli import main
from jobcrawl.index import company_network

MISSING = [m for m in ('leidenalg', 'igraph') if importlib.util.find_spec(m) is None]
need_leiden = unittest.skipUnless(
    HAVE_NUMPY and not MISSING,
    NUMPY_REASON if not HAVE_NUMPY else 'missing: %s' % ', '.join(MISSING),
)


class OptimizeNeighborhood(unittest.TestCase):
    def test_calls_evaluate_clustering_once_with_fixed_config(self):
        fake = {
            'k': 8, 'resolution': 1.8, 'modularity': 0.5, 'quality_score': 0.5,
            'num_clusters': 3, 'max_size': 6, 'min_size': 4, 'max_share': 0.3,
            'sizes': [6, 5, 4], 'membership': [], 'knn_idx': [], 'knn_sim': [],
        }
        sentinel = object()
        with mock.patch.object(company_network, 'evaluate_clustering', return_value=fake) as m:
            got = company_network.optimize_neighborhood(sentinel, log=lambda _: None)
        m.assert_called_once_with(sentinel, 8, 1.8)
        self.assertIs(got, fake)


@need_leiden
class CompanyNetworkBuild(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='jc-cnet-')
        self.vectors = os.path.join(self.tmp, 'vectors')
        os.makedirs(self.vectors, exist_ok=True)
        self.slugs = [f'company-{i:02d}' for i in range(16)]
        write_company_vectors(self.vectors, self.slugs, dim=16)
        self.cat_path = os.path.join(self.tmp, 'companies.json')
        with open(self.cat_path, 'w', encoding='utf-8') as fh:
            json.dump({
                'companies': [
                    {'slug': s, 'name': f'Company {i}', 'field': 'Space' if i % 2 == 0 else 'Robotics'}
                    for i, s in enumerate(self.slugs)
                ]
            }, fh)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_build_writes_nb_graph_and_labels(self):
        import numpy as np
        payload = company_network.build(self.vectors, self.cat_path, log=lambda _: None)
        self.assertEqual(payload['k'], 8)
        self.assertEqual(payload['resolution'], 1.8)
        self.assertEqual(payload['num_companies'], 16)
        self.assertEqual(len(payload['nodes']), 16)
        self.assertGreater(len(payload['edges']), 0)
        nb = np.fromfile(os.path.join(self.vectors, 'company-nb.bin'), dtype=np.uint16)
        self.assertEqual(nb.size, 16 * 8)
        with open(os.path.join(self.vectors, 'company-graph.json'), encoding='utf-8') as fh:
            self.assertEqual(json.load(fh)['num_companies'], 16)
        with open(os.path.join(self.vectors, 'atlas-labels.json'), encoding='utf-8') as fh:
            self.assertEqual(len(json.load(fh)['companies']), payload['num_groups'])

    def test_cli_missing_vectors_exits_2(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main(['company-network', '--vectors', os.path.join(self.tmp, 'missing'), '--catalogue', self.cat_path])
        self.assertEqual(code, 2)
        self.assertIn('jobcrawl company-network:', err.getvalue())


if __name__ == '__main__':
    unittest.main()
