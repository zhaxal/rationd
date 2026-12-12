import Head from "next/head";
import AuthForm from "@/components/AuthForm";

export default function LoginPage() {
  return (
    <>
      <Head>
        <title>Log in — rationd</title>
      </Head>
      <AuthForm mode="login" />
    </>
  );
}
