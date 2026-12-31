import path from 'node:path';
import { env } from '../../config/env.js';
import { getSupabase } from '../../config/supabase.js';
import { invalidateRepoCache } from '../cache.service.js';
import { invalidateRepoContextCache } from '../../routes/assistant.routes.js';
import { logger } from '../../utils/logger.js';
import {
  getFileContentBySha,
  getRepositoryTree,
  getUserGitHubToken,
} from '../github.service.js';
import {
  classifyFileRole,
  detectFrameworksFromPackageJson,
  detectLanguage,
  isAnalyzableFile,
  isEntryPoint,
  isTestFile,
  shouldIgnorePath,
} from './fileClassifier.js';
import { analyzeFileCode, resolveImportToFilePath } from './codeAnalyzer.js';
import {
  detectDuplicateEndpoints,
  discoverEndpointsInFile,
  linkFrontendCallsToEndpoints,
} from './apiAnalyzer.js';
import { deduplicateDbModels, discoverDbModelsInFile, linkEndpointsToModels } from './dbAnalyzer.js';

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;

  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

async function updateJob(jobId, patch, appendLog = null) {
  const supabase = getSupabase();
  if (appendLog) {
    const { data: existing } = await supabase
      .from('analysis_jobs')
      .select('logs')
      .eq('id', jobId)
      .single();
    const logs = Array.isArray(existing?.logs) ? existing.logs : [];
    logs.push({ ts: new Date().toISOString(), message: appendLog });
    patch.logs = logs.slice(-50);
  }
  await supabase.from('analysis_jobs').update(patch).eq('id', jobId);
}

async function chunkInsert(table, rows, chunkSize = 200) {
  if (!rows.length) return [];
  const supabase = getSupabase();
  const inserted = [];
  for (let i = 0; i < rows.length; i += chunkSize) {
    const slice = rows.slice(i, i + chunkSize);
    const { data, error } = await supabase.from(table).insert(slice).select('*');
    if (error) {
      throw new Error(`Insert into ${table} failed: ${error.message}`);
    }
    if (data) inserted.push(...data);
  }
  return inserted;
}

export async function runRepositoryAnalysisJob(jobId, repository, userId, branch) {
  const supabase = getSupabase();

  try {
    await updateJob(
      jobId,
      {
        status: 'running',
        progress: 5,
        current_step: 'Fetching repository tree from GitHub',
        started_at: new Date().toISOString(),
      },
      `Starting analysis for ${repository.full_name} (branch: ${branch})`
    );

    const token = await getUserGitHubToken(userId);
    const treeResp = await getRepositoryTree(repository.owner, repository.name, branch, token);
    const allBlobs = (treeResp.tree || []).filter(
      (item) => item.type === 'blob' && !shouldIgnorePath(item.path)
    );

    // Language distribution from all non-ignored files
    const languageCounts = {};
    for (const blob of allBlobs) {
      const lang = detectLanguage(blob.path);
      if (lang !== 'Other') {
        languageCounts[lang] = (languageCounts[lang] || 0) + 1;
      }
    }

    const candidateBlobs = allBlobs
      .filter((b) => isAnalyzableFile(b.path) && (b.size || 0) <= env.analysis.maxFileBytes)
      .slice(0, env.analysis.maxFiles);

    await updateJob(
      jobId,
      {
        progress: 20,
        current_step: `Fetching ${candidateBlobs.length} source files`,
      },
      `Found ${allBlobs.length} files total; downloading ${candidateBlobs.length} analyzable files.`
    );

    const fetchedFiles = await mapWithConcurrency(candidateBlobs, 8, async (blob) => {
      try {
        const content = await getFileContentBySha(repository.owner, repository.name, blob.sha, token);
        return {
          path: blob.path,
          name: path.posix.basename(blob.path),
          extension: path.posix.extname(blob.path).toLowerCase(),
          language: detectLanguage(blob.path),
          sizeBytes: blob.size || Buffer.byteLength(content, 'utf8'),
          loc: content.split(/\r?\n/).length,
          sha: blob.sha,
          role: classifyFileRole(blob.path),
          isEntryPoint: isEntryPoint(blob.path),
          isTestFile: isTestFile(blob.path),
          content,
        };
      } catch (err) {
        logger.warn(`Failed to fetch blob ${blob.path}: ${err.message}`);
        return null;
      }
    });

    const files = fetchedFiles.filter(Boolean);
    const totalLoc = files.reduce((sum, f) => sum + f.loc, 0);

    // Detect frameworks & ecosystems universally across all languages
    const frameworksSet = new Set();
    for (const f of files) {
      const lowerName = f.name.toLowerCase();
      const body = f.content || '';
      if (lowerName === 'package.json') {
        for (const fw of detectFrameworksFromPackageJson(body)) frameworksSet.add(fw);
      } else if (lowerName === 'requirements.txt' || lowerName === 'pyproject.toml' || lowerName === 'pipfile') {
        frameworksSet.add('Python');
        if (/fastapi/i.test(body)) frameworksSet.add('FastAPI');
        if (/django/i.test(body)) frameworksSet.add('Django');
        if (/flask/i.test(body)) frameworksSet.add('Flask');
        if (/pytorch|torch/i.test(body)) frameworksSet.add('PyTorch');
        if (/tensorflow/i.test(body)) frameworksSet.add('TensorFlow');
      } else if (lowerName === 'go.mod') {
        frameworksSet.add('Go');
        if (/gin-gonic\/gin/i.test(body)) frameworksSet.add('Gin');
        if (/gofiber\/fiber/i.test(body)) frameworksSet.add('Fiber');
        if (/labstack\/echo/i.test(body)) frameworksSet.add('Echo');
      } else if (lowerName === 'cargo.toml') {
        frameworksSet.add('Rust');
        if (/axum/i.test(body)) frameworksSet.add('Axum');
        if (/actix-web/i.test(body)) frameworksSet.add('Actix');
        if (/tokio/i.test(body)) frameworksSet.add('Tokio');
      } else if (lowerName === 'pubspec.yaml') {
        frameworksSet.add('Dart');
        if (/flutter/i.test(body)) frameworksSet.add('Flutter');
      } else if (lowerName === 'composer.json') {
        frameworksSet.add('PHP');
        if (/laravel\/framework/i.test(body)) frameworksSet.add('Laravel');
        if (/symfony\//i.test(body)) frameworksSet.add('Symfony');
      } else if (lowerName === 'gemfile') {
        frameworksSet.add('Ruby');
        if (/rails/i.test(body)) frameworksSet.add('Rails');
        if (/sinatra/i.test(body)) frameworksSet.add('Sinatra');
      } else if (lowerName === 'package.swift') {
        frameworksSet.add('Swift');
        if (/vapor/i.test(body)) frameworksSet.add('Vapor');
      } else if (lowerName === 'pom.xml') {
        frameworksSet.add('Java');
        if (/spring-boot/i.test(body)) frameworksSet.add('Spring Boot');
      } else if (lowerName.endsWith('.csproj') || lowerName.endsWith('.sln')) {
        frameworksSet.add('.NET');
        frameworksSet.add('C#');
        if (/Microsoft\.AspNetCore/i.test(body)) frameworksSet.add('ASP.NET Core');
      } else if (lowerName === 'dockerfile' || lowerName.startsWith('docker-compose.')) {
        frameworksSet.add('Docker');
      } else if (f.extension === '.kt' || f.extension === '.kts') {
        frameworksSet.add('Kotlin');
        if (/\.gradle\.kts$/i.test(f.name)) frameworksSet.add('Gradle');
        if (/androidx\.compose|@Composable/.test(body)) frameworksSet.add('Jetpack Compose');
        if (/io\.ktor/.test(body)) frameworksSet.add('Ktor');
        if (/retrofit2/.test(body)) frameworksSet.add('Retrofit');
        if (/androidx\.room/.test(body)) frameworksSet.add('Room');
        if (/dagger\.hilt/.test(body)) frameworksSet.add('Hilt');
        if (/com\.android\.application|com\.android\.library|import android\./.test(body)) {
          frameworksSet.add('Android');
        }
      } else if (lowerName === 'androidmanifest.xml') {
        frameworksSet.add('Android');
      } else if (lowerName === 'build.gradle') {
        frameworksSet.add('Gradle');
      } else if (f.extension === '.dart') {
        frameworksSet.add('Dart');
        if (/package:flutter/.test(body)) frameworksSet.add('Flutter');
      } else if (f.extension === '.swift') {
        frameworksSet.add('Swift');
        if (/import SwiftUI/.test(body)) frameworksSet.add('SwiftUI');
      }
    }

    await updateJob(
      jobId,
      {
        progress: 45,
        current_step: 'Clearing previous analysis snapshot and saving files',
      },
      `Downloaded ${files.length} files (${totalLoc} LOC).`
    );

    // Clean old snapshot for this repo so re-analysis stays accurate
    await Promise.all([
      supabase.from('api_frontend_links').delete().eq('repository_id', repository.id),
      supabase.from('api_model_links').delete().eq('repository_id', repository.id),
      supabase.from('db_relationships').delete().eq('repository_id', repository.id),
      supabase.from('api_endpoints').delete().eq('repository_id', repository.id),
      supabase.from('db_models').delete().eq('repository_id', repository.id),
      supabase.from('file_dependencies').delete().eq('repository_id', repository.id),
      supabase.from('code_symbols').delete().eq('repository_id', repository.id),
    ]);
    await supabase.from('repo_files').delete().eq('repository_id', repository.id);

    const savedFiles = await chunkInsert(
      'repo_files',
      files.map((f) => ({
        repository_id: repository.id,
        path: f.path,
        name: f.name,
        extension: f.extension,
        language: f.language,
        loc: f.loc,
        size_bytes: f.sizeBytes,
        sha: f.sha,
        role: f.role,
        is_entry_point: f.isEntryPoint,
        is_test_file: f.isTestFile,
        // Cap stored content snippet to 50k chars per file for grounded Q&A
        content: f.content.slice(0, 50000),
      })),
      100
    );

    const fileIdByPath = new Map(savedFiles.map((sf) => [sf.path, sf.id]));
    const allFilePathsSet = new Set(savedFiles.map((sf) => sf.path));
    const fileContentsById = new Map(savedFiles.map((sf) => [sf.id, sf.content || '']));

    await updateJob(jobId, {
      progress: 65,
      current_step: 'Running AST code, API, and database analyzers',
    });

    const symbolRows = [];
    const depRows = [];
    const rawEndpoints = [];
    const frontendCalls = [];
    const rawModels = [];
    const rawRelationships = [];

    for (const f of files) {
      const fileId = fileIdByPath.get(f.path);
      if (!fileId) continue;

      const { symbols, imports, ast } = analyzeFileCode(f.path, f.content);
      for (const s of symbols) {
        symbolRows.push({
          repository_id: repository.id,
          file_id: fileId,
          name: s.name,
          kind: s.kind,
          start_line: s.startLine,
          end_line: s.endLine,
          params: s.params,
          is_exported: s.isExported,
        });
      }

      for (const imp of imports) {
        const resolvedPath = imp.isExternal
          ? null
          : resolveImportToFilePath(f.path, imp.targetPath, allFilePathsSet);
        depRows.push({
          repository_id: repository.id,
          source_file_id: fileId,
          target_path: resolvedPath || imp.targetPath,
          target_file_id: resolvedPath ? fileIdByPath.get(resolvedPath) || null : null,
          import_type: imp.importType,
          imported_names: imp.importedNames,
          is_external: imp.isExternal,
          line_number: imp.lineNumber,
        });
      }

      const apiResult = discoverEndpointsInFile(f.path, f.content, ast);
      rawEndpoints.push(...apiResult.endpoints);
      frontendCalls.push(...apiResult.frontendCalls);

      const dbResult = discoverDbModelsInFile(f.path, f.content);
      rawModels.push(...dbResult.models);
      rawRelationships.push(...dbResult.relationships);
    }

    detectDuplicateEndpoints(rawEndpoints);

    await updateJob(
      jobId,
      {
        progress: 85,
        current_step: 'Persisting dependency, API, and DB relationship graphs',
      },
      `Extracted ${symbolRows.length} symbols, ${depRows.length} dependencies, ${rawEndpoints.length} APIs, ${rawModels.length} DB models.`
    );

    await chunkInsert('code_symbols', symbolRows);
    await chunkInsert('file_dependencies', depRows);

    const savedEndpoints = await chunkInsert(
      'api_endpoints',
      rawEndpoints
        .filter((ep) => fileIdByPath.has(ep.filePath))
        .map((ep) => ({
          repository_id: repository.id,
          file_id: fileIdByPath.get(ep.filePath),
          method: ep.method,
          path: ep.path,
          normalized_path: ep.normalizedPath,
          router_prefix: ep.routerPrefix,
          handler_name: ep.handlerName,
          middlewares: ep.middlewares,
          path_params: ep.pathParams,
          query_params: ep.queryParams,
          body_fields: ep.bodyFields,
          response_info: ep.responseInfo,
          auth_required: ep.authRequired,
          auth_middlewares: ep.authMiddlewares,
          start_line: ep.startLine,
          end_line: ep.endLine,
          is_duplicate: ep.isDuplicate,
          conflict_with: ep.conflictWith,
          framework: ep.framework,
        }))
    );

    const frontendLinks = linkFrontendCallsToEndpoints(frontendCalls, savedEndpoints);
    await chunkInsert(
      'api_frontend_links',
      frontendLinks
        .filter((l) => fileIdByPath.has(l.frontendFilePath))
        .map((l) => ({
          repository_id: repository.id,
          endpoint_id: l.endpointId,
          frontend_file_id: fileIdByPath.get(l.frontendFilePath),
          http_method: l.httpMethod,
          raw_url: l.rawUrl,
          client_type: l.clientType,
          line_number: l.lineNumber,
          confidence: l.confidence,
        }))
    );

    const uniqueModels = deduplicateDbModels(rawModels);
    const savedModels = await chunkInsert(
      'db_models',
      uniqueModels
        .filter((m) => fileIdByPath.has(m.filePath))
        .map((m) => ({
          repository_id: repository.id,
          file_id: fileIdByPath.get(m.filePath),
          name: m.name,
          table_name: m.tableName,
          orm_type: m.ormType,
          fields: m.fields,
          start_line: m.startLine,
          end_line: m.endLine,
        }))
    );

    const modelIdByName = new Map();
    for (const m of savedModels) {
      modelIdByName.set(m.name.toLowerCase(), m.id);
      if (m.table_name) modelIdByName.set(m.table_name.toLowerCase(), m.id);
    }

    const relRows = rawRelationships
      .filter((r) => modelIdByName.has(r.sourceModelName.toLowerCase()))
      .map((r) => ({
        repository_id: repository.id,
        source_model_id: modelIdByName.get(r.sourceModelName.toLowerCase()),
        target_model_name: r.targetModelName,
        target_model_id: modelIdByName.get(r.targetModelName.toLowerCase()) || null,
        relation_type: r.relationType,
        field_name: r.fieldName,
        line_number: r.lineNumber,
      }));
    await chunkInsert('db_relationships', relRows);

    const apiModelLinks = linkEndpointsToModels(savedEndpoints, savedModels, fileContentsById);
    await chunkInsert(
      'api_model_links',
      apiModelLinks.map((l) => ({
        repository_id: repository.id,
        ...l,
      }))
    );

    const roleCounts = {};
    for (const f of files) {
      roleCounts[f.role] = (roleCounts[f.role] || 0) + 1;
    }

    const architectureSummary = {
      roleDistribution: roleCounts,
      entryPoints: files.filter((f) => f.isEntryPoint).map((f) => f.path),
      apiCount: savedEndpoints.length,
      duplicateApiCount: savedEndpoints.filter((e) => e.is_duplicate).length,
      protectedApiCount: savedEndpoints.filter((e) => e.auth_required).length,
      dbModelCount: savedModels.length,
      dbRelationshipCount: relRows.length,
      frontendApiLinkCount: frontendLinks.length,
      testFileCount: files.filter((f) => f.isTestFile).length,
    };

    const stats = {
      filesAnalyzed: savedFiles.length,
      totalLoc,
      symbols: symbolRows.length,
      dependencies: depRows.length,
      endpoints: savedEndpoints.length,
      frontendLinks: frontendLinks.length,
      dbModels: savedModels.length,
      dbRelationships: relRows.length,
      apiModelLinks: apiModelLinks.length,
    };

    await supabase
      .from('repositories')
      .update({
        languages: languageCounts,
        frameworks: [...frameworksSet],
        architecture_summary: architectureSummary,
        file_count: savedFiles.length,
        total_loc: totalLoc,
        last_commit_sha: treeResp.sha || null,
        last_analyzed_at: new Date().toISOString(),
      })
      .eq('id', repository.id);

    await updateJob(
      jobId,
      {
        status: 'completed',
        progress: 100,
        current_step: 'Completed',
        stats,
        completed_at: new Date().toISOString(),
      },
      'Repository analysis completed successfully.'
    );
    await invalidateRepoCache(repository.id);
    invalidateRepoContextCache(repository.id);
  } catch (err) {
    logger.error(`Analysis job ${jobId} failed: ${err.message}`, err.stack);
    await updateJob(
      jobId,
      {
        status: 'failed',
        current_step: 'Failed',
        error_message: err.message,
        completed_at: new Date().toISOString(),
      },
      `ERROR: ${err.message}`
    );
  }
}
