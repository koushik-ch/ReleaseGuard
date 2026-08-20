import groovy.json.JsonSlurperClassic

pipeline {
  agent any

  options {
    disableConcurrentBuilds()
    timestamps()
    timeout(time: 35, unit: 'MINUTES')
  }

  parameters {
    choice(
      choices: ['good', 'warning', 'bad'],
      description: 'Scenario is baked into the candidate image before deployment.',
      name: 'SCENARIO',
    )
  }

  stages {
    stage('Checkout and test') {
      steps {
        checkout scm
        sh '''#!/usr/bin/env bash
          set -euo pipefail
          corepack enable
          pnpm install --frozen-lockfile
          pnpm format:check
          pnpm lint
          pnpm typecheck
          pnpm test
        '''
      }
    }

    stage('Build immutable local images') {
      steps {
        sh '''#!/usr/bin/env bash
          set -euo pipefail
          test -f .env || cp .env.example .env
          pnpm demo:images:build
        '''
      }
    }

    stage('Start services and deploy migrations') {
      steps {
        withCredentials([
          string(credentialsId: 'releaseguard-api-token', variable: 'RELEASEGUARD_JENKINS_TOKEN'),
          string(credentialsId: 'releaseguard-gateway-token', variable: 'GATEWAY_ADMIN_TOKEN'),
        ]) {
          sh '''#!/usr/bin/env bash
            set -euo pipefail
            pnpm verify:infra
            pnpm verify:migrations
            pnpm verify:telemetry
            docker compose up -d --no-build releaseguard-api releaseguard-worker inventory checkout-stable checkout-canary gateway
          '''
        }
      }
    }

    stage('Prepare, observe, and analyze') {
      steps {
        withCredentials([
          string(credentialsId: 'releaseguard-api-token', variable: 'RELEASEGUARD_JENKINS_TOKEN'),
          string(credentialsId: 'releaseguard-gateway-token', variable: 'GATEWAY_ADMIN_TOKEN'),
        ]) {
          sh '''#!/usr/bin/env bash
            set -euo pipefail
            node scripts/run-release-scenario.mjs \
              --phase prepare \
              --scenario "${SCENARIO}" \
              --artifact artifacts/releaseguard-release.json
          '''
        }
      }
    }

    stage('Choose final action') {
      steps {
        script {
          def summary = new JsonSlurperClassic().parseText(readFile('artifacts/releaseguard-release.json'))
          def verdict = summary.decision.verdict

          if (verdict == 'PROMOTE') {
            env.RELEASEGUARD_FINAL_ACTION = 'PROMOTE'
          } else if (verdict == 'ROLLBACK') {
            env.RELEASEGUARD_FINAL_ACTION = 'ROLLBACK'
          } else {
            env.RELEASEGUARD_FINAL_ACTION = timeout(time: 5, unit: 'MINUTES') {
              input(
                message: "Deterministic verdict is ${verdict}. Select the Jenkins-owned final action.",
                parameters: [choice(choices: ['ROLLBACK', 'PROMOTE'], name: 'FINAL_ACTION')],
              )
            }
          }
        }
      }
    }

    stage('Guarded finalization') {
      steps {
        withCredentials([
          string(credentialsId: 'releaseguard-api-token', variable: 'RELEASEGUARD_JENKINS_TOKEN'),
          string(credentialsId: 'releaseguard-gateway-token', variable: 'GATEWAY_ADMIN_TOKEN'),
        ]) {
          sh '''#!/usr/bin/env bash
            set -euo pipefail
            node scripts/run-release-scenario.mjs \
              --phase finalize \
              --action "${RELEASEGUARD_FINAL_ACTION}" \
              --artifact artifacts/releaseguard-release.json
          '''
        }
      }
    }

    stage('Record deployment result') {
      steps {
        script {
          def summary = new JsonSlurperClassic().parseText(readFile('artifacts/releaseguard-release.json'))
          def finalStatus = summary.final.release.status

          if (finalStatus == 'ROLLED_BACK') {
            error("Release ${summary.releaseId} was safely rolled back; marking this deployment build failed.")
          }

          if (finalStatus != 'PROMOTED') {
            error("Release ${summary.releaseId} ended in unexpected terminal state ${finalStatus}.")
          }
        }
      }
    }
  }

  post {
    failure {
      withCredentials([
        string(credentialsId: 'releaseguard-api-token', variable: 'RELEASEGUARD_JENKINS_TOKEN'),
        string(credentialsId: 'releaseguard-gateway-token', variable: 'GATEWAY_ADMIN_TOKEN'),
      ]) {
        sh '''#!/usr/bin/env bash
          set +e
          if [[ -f artifacts/releaseguard-release.json ]]; then
            node scripts/run-release-scenario.mjs \
              --phase finalize \
              --action ROLLBACK \
              --artifact artifacts/releaseguard-release.json
          fi
          exit 0
        '''
      }
    }
    always {
      sh '''#!/usr/bin/env bash
        set +e
        docker compose ps
        exit 0
      '''
      archiveArtifacts artifacts: 'artifacts/**/*.json', allowEmptyArchive: true, fingerprint: true
    }
  }
}
